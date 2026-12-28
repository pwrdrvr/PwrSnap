// ⚠️ Keep this side-effect import FIRST: with PWRSNAP_STARTUP_PROFILE=1 it
// starts the main-process CPU profiler before the rest of the bundle
// evaluates. No-op otherwise. See startup-profiler.ts.
import "./startup-profile-boot";
// ⚠️ Keep this second, ahead of anything that imports sharp: in Electron on
// Linux it steers sharp to its WebAssembly build before sharp loads. See
// sharp-wasm-steer.ts.
import { sharpWasmSteerDecision } from "./sharp-wasm-steer";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { NativeMcpBridge } from "./ai/mcp/native-mcp-bridge";
import { mcpExecutablePath } from "./ai/mcp/mcp-executable";
import {
  app,
  BaseWindow,
  BrowserWindow,
  dialog,
  globalShortcut,
  Menu,
  nativeImage,
  nativeTheme,
  safeStorage,
  shell,
  webContents
} from "electron";
import {
  EVENT_CHANNELS,
  hasObsoleteCodexDefaults,
  revealInFileManagerLabel,
  shortcutPlatformFromString
} from "@pwrsnap/shared";
import type {
  CaptureInvocationTrigger,
  Settings,
  SettingsChangedEvent
} from "@pwrsnap/shared";
import {
  cancelSelectorForUser,
  disposeRegionSelector,
  pauseRegionSelectorForUpdateClose,
  pickRegion,
  preWarmRegionSelector
} from "./capture/region-selector";
import { finishSelectorCancellation } from "./capture/selector-cancellation";
import { startRecordingFromSelection } from "./recording/record-from-selection";
import { guardScreenCapture } from "./capture/screen-permission-gate";
import { ensureCapturesDirReady } from "./capture/capture-storage-gate";
import {
  createInteractiveCaptureTrigger,
  dispatchInteractiveCapture
} from "./capture/capture-trigger";
import {
  INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS,
  createInteractiveCaptureHotkeyGate,
  type InteractiveCaptureHotkeyDecision
} from "./capture/interactive-capture-hotkey-gate";
import { reconcileCapturesLocationOnBoot } from "./capture/capture-location-reconciliation";
import { getAppIconPath } from "./app-icons/app-icon-cache";
import {
  disposeFloatOver,
  getFloatOverWindowIdForE2E,
  setFloatOverRecentSidebarVisible,
  setFloatOverState
} from "./float-over";
import { bus } from "./command-bus";
import { markStartup, startupProfilingEnabled } from "./startup-profiler";
import { installDevelopmentDockIcon } from "./development-dock-icon";
import {
  buildApplicationMenuTemplate,
  PASTE_FROM_CLIPBOARD_MENU_ID,
  type ApplicationMenuActions,
  type MenuSourceWindow,
  type OpenWindowEntry
} from "./application-menu";
import { formatDiagnosticsInfo } from "./diagnostics-info";
import { pickExportDestination } from "./export-destination-picker";
import { isAllowedExternalUrl } from "./external-url-allowlist";
import { installTerminalSignalShutdown } from "./terminal-signal-shutdown";
import { installSystemShutdown } from "./system-shutdown";
import { installTransientWindowTeardown } from "./transient-window-teardown";
import {
  applyWindowsChromiumStartupFeaturePolicy
} from "./windows-chromium-startup-policy";
import { applyLinuxGlobalShortcutStartup } from "./hotkeys/linux-global-shortcut-startup";
import { applyDarwinKeychainStartupPolicy } from "./darwin-keychain-startup-policy";
import {
  applyRememberedLinuxPasswordStore,
  relaunchForLinuxSecretStore
} from "./linux-password-store";
import { getDesktopSecretStore } from "./settings/desktop-secret-store";
// (showFloatOverForCapture is no longer called from the bootstrap;
// the capture-handlers `capture:interactive` now drives the entire
// float-over lifecycle. Kept as an export from float-over.ts for the
// agent-flow / headless path.)
import { disposeFocusSink, installFocusSink } from "./focus-sink";
import {
  registerAppCommonHandlers,
  registerAppUpdateHandlers,
  registerAppWindowHandlers,
  resolveAppVersion
} from "./handlers/app-handlers";
import {
  librarySourceWindowIds,
  registerCaptureHandlers,
  registerCaptureSaveAsHandler
} from "./handlers/capture-handlers";
import { pasteFromClipboardMenuEnabled } from "./clipboard/paste-menu-hint";
import { registerCaptureVideoHandler } from "./handlers/capture-video-handler";
import { registerAcpHandlers } from "./handlers/acp-handlers";
import { getToolRpcServer } from "./ai/mcp/pwrsnap-tool-rpc-server";
import { closeAcpAgentPool } from "./ai/acp-agent-pool";
import { closeCodexAgentPool } from "./ai/codex-agent-pool";
import { registerClipboardHandlers } from "./handlers/clipboard-handlers";
import { registerChatgptPlanHandlers } from "./handlers/chatgpt-plan-handlers";
import { registerCodexHandlers } from "./handlers/codex-handlers";
import {
  productionRepairDeps,
  registerEnrichmentRepairHandlers
} from "./handlers/enrichment-repair-handlers";
import { registerDiagnosticsHandlers } from "./handlers/diagnostics-handlers";
import {
  registerLogsHandlers,
  registerRendererErrorHandler
} from "./handlers/logs-handlers";
import {
  disposeCodexProfileHandlers,
  registerCodexProfileHandlers
} from "./handlers/codex-profile-handlers";
import { registerLibraryChatHandlers } from "./handlers/library-chat-handlers";
import { registerSizzleChatHandlers } from "./handlers/sizzle-chat-handlers";
import { registerRenderHandlers } from "./handlers/render-handlers";
import { registerEditorHandlers } from "./handlers/editor-handlers";
import { registerExportHandler } from "./handlers/export-handler";
import { registerFloatOverHandlers } from "./handlers/float-over-handlers";
import { registerLayersHandlers } from "./handlers/layers-handlers";
import {
  gcHardDeleteCaptures,
  registerLibraryDataHandlers,
  registerLibraryWindowHandlers
} from "./handlers/library-handlers";
import {
  registerRecordingHandlers,
  registerVideoSaveExportHandler
} from "./handlers/recording-handlers";
import { registerBurstHandlers } from "./handlers/burst-handlers";
import { registerDerivedCacheCleanupOwner } from "./handlers/derived-cache-handlers";
import {
  disposeRecordingController,
  installRecordingController
} from "./recording/recording-controller";
import {
  disposeRecordingFrame,
  installRecordingFrame
} from "./recording/recording-frame";
import { readRecordingReadiness } from "./recording/recording-permissions";
import { getRecordingService } from "./recording/recording-service";
import {
  getRecordingState,
  isRecordingActive,
  setRecordingState,
  subscribeToRecordingState
} from "./recording/recording-state";
import {
  recordingBackendCapabilities,
  videoHotkeyAction
} from "./recording/recording-capabilities";
import { installMediaPermissionPolicy } from "./media-permissions";
import { installNavigationGuard } from "./navigation-guard";
import { videoAssetDir } from "./recording/video-frames";
import {
  getDesktopSettingsServices,
  getLocalAgentAuditService,
  getLocalAgentGrantService,
  onSettingsChanged,
  registerSettingsDataHandlers,
  registerSettingsWindowHandlers
} from "./handlers/settings-handlers";
import { registerStorageHandlers } from "./handlers/storage-handlers";
import { registerCaptureStorageHandlers } from "./handlers/capture-storage-handlers";
import { registerSizzleHandlers } from "./handlers/sizzle-handlers";
import { registerSizzleTimelineRenderHandlers } from "./handlers/sizzle-timeline-render-handlers";
import { registerCartHandlers } from "./handlers/cart-handlers";
import { getSizzleStore } from "./sizzle/sizzle-store";
import {
  installSizzleQuitBarrier,
  isSizzleQuitDeferred
} from "./sizzle/sizzle-close-barrier";
import { getDesktopSettingsStore } from "./settings/desktop-settings-store";
import {
  HotkeyRegistrationManager,
  type HotkeyKind
} from "./hotkeys/hotkey-registration-manager";
import { createWaylandShortcutPortal } from "./hotkeys/wayland-shortcut-portal";
import { linuxWindowBackend } from "./linux-window-placement";
import { hotkeyRecorderSuspension } from "./hotkeys/hotkey-recorder-suspension-instance";
import {
  createHotkeyRecorderInputScope,
  createRemoteHotkeyRecorderInputScope
} from "./hotkeys/hotkey-recorder-input-scope";
import {
  attestSettingsHotkeyRecorderOwnerForBridge,
  isLiveSettingsHotkeyRecorderOwner
} from "./hotkeys/hotkey-recorder-owner";
import {
  registerHotkeyRecorderInputScopeHandler,
  registerHotkeyRecorderSuspensionHandlers
} from "./handlers/hotkey-recorder-handlers";
import {
  initAppUpdater,
  handleAppUpdateSelectionChanged,
  setAppUpdateInstallHandler
} from "./auto-updater";
import { disposeIpcDispatcher, registerIpcDispatcher } from "./ipc";
import { getMainLogger, initializeMainLogger } from "./log";
import {
  LocalAgentMcpServer
} from "./local-agents/mcp-server";
import { LocalAgentMcpLifecycle } from "./local-agents/local-agent-mcp-lifecycle";
import {
  LocalAgentConsentBroker,
  registerLocalAgentConsentHandlers
} from "./local-agents/local-agent-consent-broker";
import {
  getRuntimeProcessRole,
  resolveProcessRole,
  setRuntimeProcessRole
} from "./process-role";
import { peerOwnsCommand } from "./process-split/command-routing";
import { peekExperimentalProcessSplit } from "./process-split/settings-peek";
import {
  installCancellationForwarder,
  installRendererEventForwarder,
  onRelayedRendererEvent,
  relayRendererEventToPeer,
  SETTINGS_DISCOVERY_PUBLICATION_CHANNEL
} from "./process-split/event-relay";
import {
  dispatchToLibraryProcess,
  dispatchToRunningLibraryProcess,
  forwardCancellationToLibrary,
  forwardRendererEventToLibrary,
  stopLibraryProcess
} from "./process-split/library-process-supervisor";
import {
  connectAgentBridge,
  dispatchToAgentProcess,
  forwardCancellationToAgent,
  forwardRendererEventToAgent,
  isAgentBridgeConnected
} from "./process-split/agent-bridge";
import { installCodexCompatibilityEventBridge } from "./settings/codex-compatibility-event-bridge";
import {
  closeDatabase,
  getDb,
  openDatabase,
  PendingMigrationsError
} from "./persistence/db";
import {
  getCaptureById,
  listCaptures,
  listExpiredTrash
} from "./persistence/captures-repo";
import { insertVideoMetadata, setVideoCamera } from "./persistence/video-repo";
import {
  seedCapturesForE2E,
  type E2ESeedCaptureInput
} from "./persistence/e2e-capture-seed";
import { failOrphanedRunsOnBoot } from "./persistence/ai-runs-repo";
import { migrateLegacyCaptureSources } from "./persistence/capture-source-maintenance";
import { repairBaseSourceDriftOnBoot } from "./persistence/capture-base-source-repair";
import { migrateLegacyRenderCache } from "./persistence/render-cache-maintenance";
import {
  cancelScheduledRepacks,
  persistCaptureFromTempV2,
  sweepBundleTrash
} from "./persistence/bundle-store";
import { getCacheSourcePath, setCapturesLocation } from "./persistence/paths";
import { runBundleFilenameMaintenanceOnBoot } from "./persistence/bundle-filename-maintenance";
import { runVideoFilenameMaintenanceOnBoot } from "./persistence/video-filename-maintenance";
import {
  ensureEffectiveSrcPath,
  ensureLayerSourcePath,
  sweepStaleTempFiles,
  sweepTrash
} from "./persistence/source-store";
import { resolveCacheFile } from "./render/coordinator";
import { destroyTextBakePool } from "./render/text-html-bake";
import { shutdownCompositeThumbnailWorker } from "./workers/composite-thumbnail-worker-client";
import { clipboardEvents } from "./clipboard-events";
import { readMacPasteboardPng } from "./clipboard/macos-pasteboard-png";
import { clearClipboard, readClipboard, writeClipboardText } from "./clipboard/system-clipboard";
import { CHROMIUM_DISK_CACHE_LIMIT_BYTES } from "./storage/accounting";
import { installProtocolHandlers, registerSchemesAsPrivileged, type ProtocolResolver } from "./protocols";
import {
  disposeTray,
  hideTrayPopoverForE2E,
  installTray,
  measureTrayFirstPaintForE2E,
  prewarmTrayWindow,
  setTrayHotkeys,
  refreshNativeTrayMenu,
  showTrayPopoverForE2E
} from "./tray";
import {
  createMainWindow,
  findMainLibraryWindow,
  findSettingsWindow,
  installMainProcessHotCpuMonitor,
  installAppWindowFocusTracking,
  listOpenAppWindows,
  raiseWindowForAppActivate,
  reclaimDockIconIfLibraryAlive,
  scheduleDockReclaim,
  refreshWindowsTitleBarOverlay,
  hasActiveHotCpuProfilers,
  stopHotCpuProfilers,
  syncHotCpuProfilersFromSettings
} from "./window";
import {
  installContentTraceHook,
  isContentTraceArmed,
  shutdownContentTrace
} from "./diagnostics/content-trace-recorder";
import { createDiagnosticsShutdown } from "./diagnostics/diagnostics-shutdown";
import { retryQuitAfterDispatch } from "./quit-retry";
import { hasWindowTheUserCanSee, installQuitStallRecovery } from "./quit-stall-recovery";
import { installLaunchAtLoginSync, wasLaunchedAtLogin } from "./launch-at-login";
import { wireAppMenuBridge } from "./app-menu-bridge";
import {
  trackWindowFrameState,
  wireWindowControlsBridge
} from "./window-controls-bridge";
import {
  enableOpenFileForwardingToPrimary,
  forwardQueuedOpenFilesToPrimary,
  handleSecondInstanceArgv,
  markQueuedOpenFilesForwarded,
  processQueuedOpenFiles,
  singleInstanceOpenFileHandoffData,
  wireOpenFileHandler
} from "./open-file";
import { reconcileAndSweepPwrsnapImportsOnBoot } from "./import/pwrsnap-import-service";
import { recoverInterruptedVideoDuplicates } from "./capture/capture-duplicate";
import { broadcastCapturesChanged, broadcastRendererEventToLocalWindows } from "./events";

const APP_NAME = "PwrSnap";

/**
 * The window a menu click acts on. The item's `click` gives us a
 * `BaseWindow` (no `webContents`), so resolve it to the owning
 * `BrowserWindow`; fall back to the focused window if needed.
 */
function resolveMenuTargetWindow(window: Electron.BaseWindow | undefined): BrowserWindow | null {
  const candidate =
    window !== undefined && !window.isDestroyed()
      ? BrowserWindow.fromId(window.id)
      : null;
  const target = candidate ?? BrowserWindow.getFocusedWindow();
  return target === null || target.isDestroyed() ? null : target;
}

/**
 * Route a native Edit ▸ Undo / Edit ▸ Redo activation to the focused
 * window's renderer. The menu item's `click` gives us a `BaseWindow`
 * (no `webContents`), so resolve it to the owning `BrowserWindow`;
 * fall back to the focused window if needed. The renderer's edit-menu
 * bridge decides text-undo vs editor-undo based on focus.
 *
 * `triggeredByAccelerator` rides along so the renderer can drop an
 * accelerator activation that races the page keydown for the same
 * keypress (double-fire guard) while always honoring a mouse click.
 */
function sendEditCommand(
  window: Electron.BaseWindow | undefined,
  channel: (typeof EVENT_CHANNELS)["editUndo" | "editRedo"],
  event?: Electron.KeyboardEvent
): void {
  const target = resolveMenuTargetWindow(window);
  if (target === null) return;
  target.webContents.send(channel, {
    viaAccelerator: event?.triggeredByAccelerator === true
  });
}

/**
 * File ▸ Duplicate Snap / Edit a Copy → the focused window. Only the
 * Library subscribes; it acts on its selected snap. Same window resolution
 * and accelerator flag as `sendEditCommand`, for the same reasons.
 */
function sendLibraryDuplicate(
  window: Electron.BaseWindow | undefined,
  mode: "duplicate" | "edit-copy",
  event?: Electron.KeyboardEvent
): void {
  const target = resolveMenuTargetWindow(window);
  if (target === null) return;
  target.webContents.send(EVENT_CHANNELS.libraryDuplicate, {
    mode,
    viaAccelerator: event?.triggeredByAccelerator === true
  });
}

const isMac = process.platform === "darwin";
const shortcutPlatform = shortcutPlatformFromString(process.platform);

/**
 * E2E mode. When `PWRSNAP_E2E=1`, the bootstrap skips:
 *   - The global ⌘⇧P shortcut (Playwright drives capture through the
 *     command bus directly via `electronApp.evaluate(...)`; a real
 *     global shortcut would race with the host machine's keymap).
 *   - The tray icon (no Linux tray support in CI; on macOS the tray
 *     would steal focus from the test browser window).
 *   - The single-instance lock (test launches use isolated userData
 *     and must be able to run beside a real/dev PwrSnap instance).
 *   - `initAppUpdater` (below), and — enforced inside auto-updater.ts
 *     rather than here — every GitHub release read behind the
 *     `app:update:*` bus verbs, which stay registered and would
 *     otherwise spend the runner's shared anonymous GitHub quota on
 *     each spinup that opens Settings.
 * Everything else — DB, command bus, IPC dispatcher, region selector
 * pre-warm, main window — runs unchanged so the assertions exercise
 * the same code paths a real user hits.
 */
const isE2E = process.env.PWRSNAP_E2E === "1";
let pasteFromClipboardMenuItem: Electron.MenuItem | null = null;
let pasteFromClipboardRefreshSeq = 0;
let localAgentMcpLifecycle: LocalAgentMcpLifecycle | null = null;
let disposeLocalAgentMcpSettingsListener: (() => void) | null = null;
let localAgentConsentBroker: LocalAgentConsentBroker | null = null;

/** E2E uses a private endpoint while retaining production native consent. */
function createLocalAgentMcpServer(endpoint?: string): LocalAgentMcpServer {
  const { service, secrets } = getDesktopSettingsServices();
  return new LocalAgentMcpServer({
    ...(endpoint === undefined ? {} : {
      bridgeFactory: (onConnection) =>
        new NativeMcpBridge({ endpoint, allowHttp: true, onConnection })
    }),
    settings: service,
    secrets,
    grantService: getLocalAgentGrantService(),
    auditService: getLocalAgentAuditService(),
    requestConsent: (request) => {
      const broker = localAgentConsentBroker;
      if (broker === null) {
        return Promise.resolve({
          decision: "deny",
          sessionName: "",
          roleId: null,
          capabilities: []
        });
      }
      return broker.request(request);
    }
  });
}

/** Apply the persisted local-agent master gate without weakening RBAC. The
 * diagnostic env override remains a hard-off switch and E2E never binds the
 * host's real MCP endpoint. */
async function wireLocalAgentMcpLifecycle(): Promise<void> {
  if (
    isE2E ||
    process.env.PWRSNAP_DISABLE_LOCAL_AGENT_MCP === "1" ||
    localAgentMcpLifecycle !== null
  ) {
    return;
  }
  const { service } = getDesktopSettingsServices();
  // Revocation broadcasts must finish before the lifecycle subscribes. Doing
  // this inside start() makes its broadcast await a transition behind itself.
  await getLocalAgentGrantService().expireNativeSessions();
  const lifecycle = new LocalAgentMcpLifecycle({
    createServer: () => createLocalAgentMcpServer(),
    onStartError: (cause) => {
      const message = cause instanceof Error ? cause.message : String(cause);
      getMainLogger("pwrsnap:local-agent-mcp").error(
        "local-agent MCP server failed to start",
        { transport: "local_ipc", message }
      );
      void dialog.showMessageBox({
        type: "error",
        title: "Local agent access unavailable",
        message: "PwrSnap could not start its local MCP connection.",
        detail:
          "Another desktop may own the local endpoint, or the bundled relay may be unavailable. " +
          "Resolve the conflict, then turn local-agent access off and back on.",
        buttons: ["OK"],
        defaultId: 0,
        noLink: true
      });
    }
  });
  localAgentMcpLifecycle = lifecycle;

  const apply = (enabled: boolean): Promise<void> => {
    if (!enabled) localAgentConsentBroker?.denyAll();
    return lifecycle.setEnabled(enabled);
  };
  disposeLocalAgentMcpSettingsListener = onSettingsChanged((settings) => {
    if (localAgentMcpLifecycle !== lifecycle) return;
    return apply(settings.localAgents.enabled);
  });
  await apply((await service.read()).localAgents.enabled);
}

/** Reflects the most recently observed `general.developerMode` value
 *  so the menu can be re-installed on settings change without re-
 *  reading the settings file. Defaults to false until the first
 *  settings read completes. */
let lastKnownDeveloperMode = false;

function installApplicationMenu(developerMode: boolean = lastKnownDeveloperMode): void {
  // The agent process is menubar-only (Accessory policy — no app menu
  // to show); the menu belongs to the library process. Guarded here so
  // every re-install site (developer-mode flips, hotkey wiring, the
  // Window-menu list) inherits the rule without repeating it.
  if (getRuntimeProcessRole() === "agent") return;
  lastKnownDeveloperMode = developerMode;
  const openWindows = isMac ? [] : openWindowMenuEntries();
  installedWindowMenuSignature = JSON.stringify(openWindows);
  const template = buildApplicationMenuTemplate(
    { developerMode, openWindows, actions: applicationMenuActions },
    process.platform
  );
  const menu = Menu.buildFromTemplate(template);
  pasteFromClipboardMenuItem = menu.getMenuItemById(PASTE_FROM_CLIPBOARD_MENU_ID) ?? null;
  for (const item of menu.items) {
    if (item.label !== "File") continue;
    item.submenu?.on("menu-will-show", refreshPasteFromClipboardMenu);
    const newItem = item.submenu?.items.find((child) => child.label === "New");
    newItem?.submenu?.on("menu-will-show", refreshPasteFromClipboardMenu);
  }
  refreshPasteFromClipboardMenu();
  Menu.setApplicationMenu(menu);
}

/** Options for a bus command a menu item raises, placed beside the window
 *  the click came from. */
function menuDispatchOptions(
  sourceWindow: MenuSourceWindow
): Parameters<typeof bus.dispatch>[2] {
  const options: Parameters<typeof bus.dispatch>[2] = { principal: "ipc" };
  if (sourceWindow !== undefined && !sourceWindow.isDestroyed()) {
    options.sourceWindowId = sourceWindow.id;
  }
  return options;
}

/** The window list for the Window menu off macOS (macOS draws its own). */
function openWindowMenuEntries(): OpenWindowEntry[] {
  const focused = BrowserWindow.getFocusedWindow();
  return listOpenAppWindows().map(({ window, label }) => ({
    id: window.id,
    label,
    focused: window === focused
  }));
}

let windowMenuRefreshQueued = false;
/** The Window list the installed menu was built with, so a refresh can tell
 *  whether anything it shows actually changed. */
let installedWindowMenuSignature = "";

/** Rebuild the menu on the next tick so the Window list tracks windows
 *  opening, closing and taking focus. Coalesced: one window opening fires
 *  several of these events at once. Skipped when the list is unchanged —
 *  most events come from chrome that is never listed (tray popover,
 *  float-over, selector, recording HUD), and a rebuild re-runs
 *  `setApplicationMenu`, which re-sets the menu on every window. */
function queueWindowMenuRefresh(): void {
  if (windowMenuRefreshQueued) return;
  windowMenuRefreshQueued = true;
  setImmediate(() => {
    windowMenuRefreshQueued = false;
    if (JSON.stringify(openWindowMenuEntries()) === installedWindowMenuSignature) return;
    installApplicationMenu();
  });
}

/** Keep the Linux/Windows Window menu's list current. macOS lists windows
 *  itself under `role: "windowMenu"`, so nothing is wired there. */
function wireWindowMenuRefresh(): void {
  if (isMac) return;
  app.on("browser-window-focus", queueWindowMenuRefresh);
  app.on("browser-window-created", (_event, window) => {
    window.on("show", queueWindowMenuRefresh);
    window.on("hide", queueWindowMenuRefresh);
    window.on("closed", queueWindowMenuRefresh);
  });
}

async function copyDiagnosticsInfo(): Promise<void> {
  try {
    await writeClipboardText(
      formatDiagnosticsInfo({
        version: resolveAppVersion(),
        packaged: app.isPackaged,
        platform: process.platform,
        platformVersion: process.getSystemVersion(),
        arch: process.arch,
        electronVersion: process.versions.electron ?? "",
        chromeVersion: process.versions.chrome ?? "",
        nodeVersion: process.versions.node ?? ""
      })
    );
  } catch (cause) {
    getMainLogger("pwrsnap:menu").warn("copy diagnostics info failed", {
      message: cause instanceof Error ? cause.message : String(cause)
    });
    return;
  }
  // The toast only confirms a copy that has already landed. Only the
  // Library renders the toast stack, so it goes there whichever window the
  // click came from.
  findMainLibraryWindow()?.webContents.send(EVENT_CHANNELS.appNotice, {
    message: "Diagnostics info copied"
  });
}

const applicationMenuActions: ApplicationMenuActions = {
  onAbout: (window) => {
    // Decision A of the menu standard: About is Settings → About on every
    // platform, not the native panel.
    void bus.dispatch("settings:open", { page: "about" }, menuDispatchOptions(window));
  },
  onCheckForUpdates: () => {
    // NOT `app:update:check`: this verb also announces "a user is waiting
    // for this answer" on EVENT_CHANNELS.appUpdateCheckResult, which is what
    // raises the live progress card, and it holds its answer until the
    // download settles. See runMenuUpdateCheck.
    //
    // Over the bus rather than a direct call because THIS process may not be
    // the one that owns the updater: under the process split the menu is
    // installed by the library while `app:update:*` is routed to the agent.
    // Calling locally would run a second, uninitialized updater and set a
    // `userCheckRunning` flag that `app:update:userCheckRunning` — also
    // agent-routed — never reads.
    void bus.dispatch("app:update:menuCheck", {}, { principal: "ipc" });
  },
  onOpenSettings: (window) => {
    void bus.dispatch("settings:open", {}, menuDispatchOptions(window));
  },
  onPasteFromClipboard: () => {
    void runPasteFromClipboard();
  },
  onDuplicate: (window, mode, event) => sendLibraryDuplicate(window, mode, event),
  onUndo: (window, event) => sendEditCommand(window, EVENT_CHANNELS.editUndo, event),
  onRedo: (window, event) => sendEditCommand(window, EVENT_CHANNELS.editRedo, event),
  onExportLibrary: () => {
    void runExportLibrary();
  },
  onOpenSizzleReels: (window) => {
    void bus.dispatch("sizzle:open", {}, menuDispatchOptions(window));
  },
  onOpenChangelog: (window) => {
    void bus.dispatch(
      "app:openDocumentWindow",
      { kind: "changelog" },
      menuDispatchOptions(window)
    );
  },
  onOpenLicense: (window) => {
    void bus.dispatch("app:openDocumentWindow", { kind: "license" }, menuDispatchOptions(window));
  },
  onOpenThirdPartyNotices: (window) => {
    void bus.dispatch(
      "app:openDocumentWindow",
      { kind: "third-party-licenses" },
      menuDispatchOptions(window)
    );
  },
  onOpenLogs: (window) => {
    void bus.dispatch("logs:openWindow", {}, menuDispatchOptions(window));
  },
  onReloadWindow: (window) => {
    // Only PwrSnap's own windows. ⌘R / Ctrl+R reaching the region selector,
    // tray popover, float-over or recording HUD would reload that chrome
    // mid-use, so the menu never targets them.
    const target = resolveMenuTargetWindow(window);
    if (target === null) return;
    if (!listOpenAppWindows().some((entry) => entry.window === target)) return;
    target.webContents.reload();
  },
  onCopyDiagnostics: () => {
    void copyDiagnosticsInfo();
  },
  onOpenExternal: (url) => {
    // The same allowlist every outbound URL clears (navigation-guard.ts).
    if (!isAllowedExternalUrl(url)) {
      getMainLogger("pwrsnap:menu").warn("menu link refused by the external URL allowlist", {
        url
      });
      return;
    }
    shell.openExternal(url).catch((cause: unknown) => {
      getMainLogger("pwrsnap:menu").warn("menu link failed to open", {
        url,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    });
  },
  onFocusWindow: (id) => {
    const window = BrowserWindow.fromId(id);
    if (window === null || window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
  }
};

/**
 * Settles File → New → Paste from Clipboard from the clipboard's type names
 * alone (clipboard/paste-menu-hint.ts). It never reads a flavor's bytes: on
 * macOS reading the bytes of a Universal Clipboard or remote-desktop item is
 * what pulls it across the network, and this runs without the user asking
 * to paste. Where no types-only listing exists (Windows, Linux) the item is
 * simply enabled.
 *
 * The listing is async, so the answer `menu-will-show` asks for lands after
 * the menu draws. That is why macOS also refreshes on `did-become-active`:
 * a copy made in another app is listed by the time the user can open File.
 * Listing types was measured to fetch nothing, so a refresh per activation
 * costs one short helper process. An early version of the Electron 44
 * upgrade refreshed on focus with a probe that read bytes, and pulled the
 * clipboard across the network on every click into PwrSnap. A late answer
 * from an older listing never overwrites a newer one.
 */
function refreshPasteFromClipboardMenu(): void {
  const item = pasteFromClipboardMenuItem;
  if (item === null) return;
  const seq = ++pasteFromClipboardRefreshSeq;
  void pasteFromClipboardMenuEnabled().then(
    (enabled) => {
      if (seq === pasteFromClipboardRefreshSeq) item.enabled = enabled;
    },
    (cause: unknown) => {
      getMainLogger("pwrsnap:clipboard").warn("paste menu clipboard probe failed", {
        message: cause instanceof Error ? cause.message : String(cause)
      });
      // An unlistable clipboard must not leave the item stuck at an older
      // answer. Enabled is the safe hint: the command reports "no image".
      if (seq === pasteFromClipboardRefreshSeq) item.enabled = true;
    }
  );
}

async function runPasteFromClipboard(): Promise<void> {
  const log = getMainLogger("pwrsnap:clipboard");
  const result = await bus.dispatch(
    "capture:pasteFromClipboard",
    {},
    { principal: "ipc" }
  );
  if (!result.ok) {
    log.warn("paste from clipboard failed", {
      code: result.error.code,
      message: result.error.message
    });
    void dialog.showMessageBox({
      type: result.error.code === "no_image" ? "info" : "error",
      message: result.error.code === "no_image" ? "No image on the clipboard" : "Paste failed",
      detail: result.error.message
    });
    return;
  }
  const opened = await bus.dispatch(
    "library:openInLibrary",
    { captureId: result.value.id },
    { principal: "ipc" }
  );
  if (!opened.ok) {
    log.warn("paste succeeded but library open failed", {
      captureId: result.value.id,
      code: opened.error.code,
      message: opened.error.message
    });
  }
}

const interactiveCaptureHotkeyGate = createInteractiveCaptureHotkeyGate();

/** A capture hotkey pressed again while its picker is up is the user's way
 *  out, and must work even when the picker itself has stopped responding:
 *  main cancels the selector without asking its renderer. */
function cancelSelectorOnHotkeyRepress(
  decision: InteractiveCaptureHotkeyDecision,
  kind: string
): void {
  if (decision.status !== "repressed") return;
  const cancelled = cancelSelectorForUser("hotkey_repress");
  getMainLogger("pwrsnap:shortcut").info("capture hotkey re-pressed while a capture was active", {
    kind,
    ageMs: decision.ageMs,
    selectorCancelled: cancelled
  });
}

function triggerInteractiveCaptureFromHotkey(
  mode: "auto" | "region" | "window" | "timed",
  kind: "quickCapture" | "region" | "window" | "timed"
): void {
  const log = getMainLogger("pwrsnap:shortcut");
  const decision = interactiveCaptureHotkeyGate.tryStart(async () => {
    let trigger: CaptureInvocationTrigger;
    switch (kind) {
      case "quickCapture":
        trigger = createInteractiveCaptureTrigger("global_hotkey.quick_capture");
        break;
      case "region":
        trigger = createInteractiveCaptureTrigger("global_hotkey.region");
        break;
      case "window":
        trigger = createInteractiveCaptureTrigger("global_hotkey.window");
        break;
      case "timed":
        trigger = createInteractiveCaptureTrigger("global_hotkey.timed");
        break;
    }
    log.info("global hotkey fired", {
      kind,
      mode,
      invocationId: trigger.id
    });
    await runInteractiveCapture(mode, trigger);
  });
  log.info("interactive capture hotkey gate decision", {
    kind,
    mode,
    decision: decision.status,
    reason: decision.reason,
    ageMs: decision.ageMs,
    debounceMs: INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS
  });
  cancelSelectorOnHotkeyRepress(decision, kind);
  if (decision.status === "accepted") {
    void decision.completion.catch((cause: unknown) => {
      log.error("interactive capture hotkey failed unexpectedly", {
        kind,
        mode,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    });
  }
}

function triggerInteractiveRecordFromHotkey(kind: "videoCapture"): void {
  const log = getMainLogger("pwrsnap:shortcut");
  const decision = interactiveCaptureHotkeyGate.tryStart(async () => {
    // The video hotkey is a toggle: while a take is live it stops or cancels
    // rather than starting a second one. `videoHotkeyAction` is the single
    // authority on which of those the current lifecycle phase allows.
    const action = videoHotkeyAction(getRecordingState());
    log.info("global hotkey fired", { kind, mode: "video", action });
    if (action === "stop") {
      await bus.dispatch("recording:stop", {}, { principal: "ipc" });
      return;
    }
    if (action === "cancel") {
      await bus.dispatch("recording:cancel", {}, { principal: "ipc" });
      return;
    }
    if (action === "start") {
      await runInteractiveRecord();
    }
  });
  log.info("interactive capture hotkey gate decision", {
    kind,
    mode: "video",
    decision: decision.status,
    reason: decision.reason,
    ageMs: decision.ageMs,
    debounceMs: INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS
  });
  cancelSelectorOnHotkeyRepress(decision, kind);
  if (decision.status === "accepted") {
    void decision.completion.catch((cause: unknown) => {
      log.error("interactive video capture hotkey failed unexpectedly", {
        kind,
        message: cause instanceof Error ? cause.message : String(cause)
      });
    });
  }
}

function handlerFor(kind: HotkeyKind): () => void {
  const log = getMainLogger("pwrsnap:shortcut");
  switch (kind) {
    case "quickCapture":
      return () => {
        triggerInteractiveCaptureFromHotkey("auto", kind);
      };
    case "region":
      return () => {
        triggerInteractiveCaptureFromHotkey("region", kind);
      };
    case "window":
      return () => {
        triggerInteractiveCaptureFromHotkey("window", kind);
      };
    case "fullScreen":
      // Capture the display under the cursor end-to-end (no selector).
      // Same `capture:fullScreen` verb the tray's Full screen button uses.
      return () => {
        log.info("global hotkey fired", { kind });
        void runFullScreenCapture();
      };
    case "allScreens":
      // Stitch every connected display into one image. Same
      // `capture:allScreens` verb the tray uses; `"stitched"` matches
      // the Hotkeys row's "single image" description.
      return () => {
        log.info("global hotkey fired", { kind });
        void runAllScreensCapture();
      };
    case "timed":
      // 5-second countdown, then the auto-mode selector. Routed through
      // `capture:interactive` (mode `"timed"`), same as the tray's Timed button.
      return () => {
        triggerInteractiveCaptureFromHotkey("timed", kind);
      };
    case "videoCapture":
      // Fast Video Capture (issue #64). Opens the selector in auto
      // mode; the commit is routed to `recording:start` instead of
      // `capture:interactive`. This is the explicit "record video"
      // entry point and deliberately SKIPS the post-selection chooser
      // (issue #75) that ⌘⇧C now offers — `intent: "video"` turns it
      // off — so a user who reaches for this hotkey never has to
      // choose anything. That is the whole reason to keep a second
      // hotkey now that the chooser exists.
      return () => {
        triggerInteractiveRecordFromHotkey(kind);
      };
    case "reshowFloatOver":
      // Re-pop the most recent capture's float-over toast (issue: the
      // toast auto-dismisses; this brings it back without re-capturing).
      return () => {
        log.info("global hotkey fired", { kind });
        return runReshowLastFloatOver();
      };
    case "openLibrary":
      // Bring the Library forward (creating the window if it was
      // closed). Same `library:focus` verb the tray's folder button
      // dispatches; unbound by default (see the schema doc).
      return () => {
        log.info("global hotkey fired", { kind });
        void runOpenLibrary();
      };
  }
}

const useWaylandShortcutPortal = process.platform === "linux" &&
  linuxWindowBackend(process.env, app.commandLine.getSwitchValue("ozone-platform")) === "wayland";
const hotkeyRegistrationManager = new HotkeyRegistrationManager({
  platform: shortcutPlatform,
  registrar: globalShortcut,
  ...(useWaylandShortcutPortal ? {
    portal: createWaylandShortcutPortal(app.isPackaged ? "pwrsnap" : "com.pwrdrvr.pwrsnap.dev"),
    onPortalStatusChanged: () => {
      refreshNativeTrayMenu();
      broadcastRendererEventToLocalWindows(EVENT_CHANNELS.hotkeyStatusChanged, {});
      relayRendererEventToPeer(EVENT_CHANNELS.hotkeyStatusChanged, {});
    }
  } : {}),
  callbackFor: (kind) => handlerFor(kind),
  logger: getMainLogger("pwrsnap:shortcut")
});

/** Boot-time hotkey registration plus the shared settings-change listener.
 *  Subsequent hotkey edits are staged transactionally by `settings:write`;
 *  this listener updates the tray presentation and the unrelated runtime
 *  settings that share the same broadcast. */
async function wireHotkeyRegistrations(): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  // Startup storage selection hydrates this process-owned store first.
  // Hotkeys, tray, updater, capture and AI consumers all share the same
  // immutable snapshot instead of independently reading settings.json.
  const service = getDesktopSettingsStore();
  try {
    const settings = await service.read();
    hotkeyRegistrationManager.initialize(settings.hotkeys);
    setTrayHotkeys(settings.hotkeys, () => hotkeyRegistrationManager.statusSnapshot());
    // Pick up the persisted developer-mode flag and re-install the menu
    // so the View submenu matches the user's choice from the start of
    // this session (the early bootstrap call hit the false default).
    if (settings.general.developerMode !== lastKnownDeveloperMode) {
      installApplicationMenu(settings.general.developerMode);
    }
  } catch (cause) {
    log.warn("hotkey wire-up: initial read failed (continuing with no bindings)", {
      message: cause instanceof Error ? cause.message : String(cause)
    });
  }
  onSettingsChanged((settings) => {
    setTrayHotkeys(settings.hotkeys, () => hotkeyRegistrationManager.statusSnapshot());
    if (settings.general.developerMode !== lastKnownDeveloperMode) {
      installApplicationMenu(settings.general.developerMode);
    }
    handleAppUpdateSelectionChanged();
    // Theme may have changed — re-color the Windows title-bar overlay so the
    // caption strip tracks the active theme (no-op off win32).
    refreshWindowsTitleBarOverlay();
  });
  // System appearance flip (theme = "system" following the OS) — same re-color.
  nativeTheme.on("updated", refreshWindowsTitleBarOverlay);
  // Startup permission-routing decision (Fast Video Capture, issue
  // #64). Reads the current permission readiness; if any capability
  // needs attention AND the fingerprint differs from the last one we
  // routed for, opens Settings to the System Permissions page and
  // writes the new fingerprint back so a subsequent unchanged launch
  // doesn't re-nag. On darwin only — the Linux/CI build has no
  // permission surface to route to.
  //
  // BUT never route on a truly fresh install (`screenCapturePrompted ===
  // false`, i.e. the user has never attempted a capture). macOS reports
  // `denied` for screen before we've ever asked — indistinguishable from
  // an explicit denial — so routing here would dead-end on a Privacy
  // pane that doesn't list PwrSnap yet. Instead the empty Library breathes
  // its Quick Capture button, and the first capture fires the OS prompt
  // on demand (see capture/screen-permission-gate.ts). We only auto-route
  // once the user has engaged and a permission is still blocking them.
  //
  // We gate on SCREEN RECORDING only — not the full `needsAttention`
  // predicate. Microphone and System Audio are OPTIONAL: nothing uses
  // them until the user explicitly opts into mic/system-audio on a video
  // recording, at which point `recording:start` requests them at point of
  // use. Letting an un-asked microphone (`not-determined`) drag the user
  // to Settings on every launch is a nag for a capability we don't even
  // use yet. (When mic features ship, request them in-context, not here.)
  if (process.platform === "darwin") {
    try {
      const settings = await service.read();
      const readiness = readRecordingReadiness();
      if (
        settings.recording.screenCapturePrompted &&
        readiness.screenRecording !== "granted" &&
        readiness.fingerprint !== settings.recording.lastRoutedPermissionFingerprint
      ) {
        log.info("routing to System Permissions on startup", {
          fingerprint: readiness.fingerprint,
          screenRecording: readiness.screenRecording,
          microphone: readiness.microphone,
          systemAudio: readiness.systemAudio
        });
        await service.write({
          recording: { lastRoutedPermissionFingerprint: readiness.fingerprint }
        });
        void bus.dispatch(
          "settings:open",
          { page: "system-permissions" },
          { principal: "ipc" }
        );
      }
    } catch (cause) {
      log.warn("startup permission routing skipped", {
        message: cause instanceof Error ? cause.message : String(cause)
      });
    }
  }
}

async function runExportLibrary(): Promise<void> {
  const log = getMainLogger("pwrsnap:export");
  const destDir = await pickExportDestination();
  if (destDir === null) return;
  const dispatched = await bus.dispatch("library:export", { destDir }, { principal: "ipc" });
  if (!dispatched.ok) {
    log.warn("export library failed", { code: dispatched.error.code, message: dispatched.error.message });
    void dialog.showMessageBox({
      type: "error",
      message: "Export failed",
      detail: dispatched.error.message
    });
    return;
  }
  log.info("export library succeeded", { destDir: dispatched.value.destDir });
  void dialog.showMessageBox({
    type: "info",
    message: "Library exported",
    detail: `Snapshot at ${dispatched.value.destDir}`,
    buttons: [revealInFileManagerLabel(process.platform), "OK"],
    defaultId: 0
  }).then((response) => {
    if (response.response === 0) shell.showItemInFolder(dispatched.value.manifestPath);
  });
}

async function runInteractiveCapture(
  mode: "auto" | "region" | "window" | "timed" = "auto",
  trigger: CaptureInvocationTrigger = createInteractiveCaptureTrigger(
    "global_hotkey.quick_capture"
  )
): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  // The Quick Capture hotkey explicitly uses 'auto' mode — snap to a
  // window if the cursor is over one, drag for a free rect otherwise.
  // The Region / Window hotkeys force the selector into pure-rect /
  // pure-window mode respectively. 'timed' runs the 5s countdown then
  // falls into the auto picker.
  //
  // The handler owns the full lifecycle now (pre-show / populate /
  // hide-selector / activate-prev-app). We just wait for it to
  // finish and log non-cancellation errors.
  const result = await dispatchInteractiveCapture(trigger, mode);
  if (!result.ok && result.error.code !== "cancelled") {
    log.warn("capture:interactive failed", {
      code: result.error.code,
      message: result.error.message,
      mode
    });
  }
}

/** Full Screen hotkey — capture the display under the cursor with no
 *  selector. Mirrors the tray's Full screen button (`capture:fullScreen`). */
async function runFullScreenCapture(): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  const result = await bus.dispatch("capture:fullScreen", {}, { principal: "ipc" });
  if (!result.ok && result.error.code !== "cancelled") {
    log.warn("capture:fullScreen failed", {
      code: result.error.code,
      message: result.error.message
    });
  }
}

/** All Screens hotkey — stitch every connected display into a single
 *  image. Mirrors the tray's stitched All screens button (`capture:allScreens`,
 *  stitched mode). */
async function runAllScreensCapture(): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  const result = await bus.dispatch(
    "capture:allScreens",
    { mode: "stitched" },
    { principal: "ipc" }
  );
  if (!result.ok && result.error.code !== "cancelled") {
    log.warn("capture:allScreens failed", {
      code: result.error.code,
      message: result.error.message
    });
  }
}

/** Re-show last Float-Over hotkey — re-pop the most recent live
 *  capture's toast over the screen without re-capturing. Reads the
 *  newest non-deleted capture straight from the repo (the float-over
 *  module keeps no persistent "last capture" of its own — its state
 *  resets to hidden on dismiss). No-op when the library is empty. */
function runReshowLastFloatOver(): void {
  const log = getMainLogger("pwrsnap:shortcut");
  // Runs inside a globalShortcut callback, so swallow + log any error
  // (a transient repo read failure, say) rather than letting it throw
  // out of the handler — same discipline as the bus-dispatch hotkeys.
  try {
    const { rows } = listCaptures({ limit: 1 });
    const last = rows[0];
    if (last === undefined) {
      log.info("re-show last float-over: no captures yet");
      return;
    }
    // Pass the full record so the toast populates immediately without a
    // renderer round-trip back to the library store.
    setFloatOverState({ kind: "show-loaded", captureId: last.id, record: last });
  } catch (cause) {
    log.warn("re-show last float-over failed", {
      message: cause instanceof Error ? cause.message : String(cause)
    });
  }
}

/** Open Library hotkey — raise the singleton Library window, creating
 *  it if the user closed it. Routed through the bus (not
 *  `bringLibraryForward` directly) so two-process mode dispatches it to
 *  whichever process owns the window, same as the tray's folder button.
 *  Rejections are swallowed + logged for the same reason
 *  `runReshowLastFloatOver` swallows: this runs inside a globalShortcut
 *  callback, where a throw has nowhere to go. */
async function runOpenLibrary(): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  try {
    const result = await bus.dispatch("library:focus", {}, { principal: "ipc" });
    if (!result.ok) {
      log.warn("library:focus failed", {
        code: result.error.code,
        message: result.error.message
      });
    }
  } catch (cause) {
    log.warn("library:focus threw", {
      message: cause instanceof Error ? cause.message : String(cause)
    });
  }
}

/**
 * Fast Video Capture entry (issue #64). Opens the selector to pick a
 * region/window, then routes the commit to `recording:start` instead
 * of `capture:interactive`. The explicit "record" entry point used by
 * the videoCapture hotkey and the tray's Record button — it skips the
 * Snap-vs-Record chooser by design, which is the whole reason to keep
 * a second hotkey now that the chooser exists.
 *
 * Only the PICKER half lives here. The post-commit half is shared with
 * the chooser: see `startRecordingFromSelection`.
 */
async function runInteractiveRecord(
  protectWindowIds: readonly number[] = []
): Promise<void> {
  const log = getMainLogger("pwrsnap:shortcut");
  if (getRecordingState().phase === "failed") {
    log.info("recording start ignored while a failure awaits Retry or Dismiss");
    return;
  }
  // Gate BEFORE pickRegion, exactly like `capture:interactive`. The
  // selector freezes a screen snapshot on show(), which is all-black on
  // a Mac without Screen Recording permission — so on a first-ever (or
  // since-revoked) attempt we must fire the macOS prompt / route to
  // System Settings here, NOT paint an empty selector and only discover
  // the wall after the user has dragged a region and committed.
  // `recording:start` re-checks (idempotent when granted); when blocked
  // we bail before showing anything, so there's no selector to tear
  // down and no focus to restore.
  const blocked = await guardScreenCapture();
  if (blocked !== null) return;
  const storageBlocked = await ensureCapturesDirReady();
  if (storageBlocked !== null) return;

  // Pick a rect / window via the existing region selector. We can't
  // route through capture:interactive (which persists an image on
  // commit), so we drive the region-selector module directly. On
  // commit we have the rect + displayId + (optional) snappedWindowId,
  // exactly the inputs `recording:start` wants.
  //
  // Imports are static (see file head). An earlier version used
  // `await import(...)` here to avoid a perceived circular-dep risk,
  // but electron-vite's main-process code-splitting paid the load+
  // parse cost on first invocation — ⌘⇧V's first press took ~5
  // seconds before the picker appeared (subsequent invocations were
  // instant because the chunks were cached). Static imports add no
  // measurable boot cost and remove the cold-press latency.
  // Read settings before the picker so the selector's cursor toggle
  // seeds from the persisted default. Reused below for audio
  // capabilities + the cursor value passed to `recording:start`.
  const settings = await getDesktopSettingsStore().read();
  const recordingSources = recordingBackendCapabilities().sources;
  const selection = await pickRegion({
    mode: "auto",
    keepPwrSnapChrome: false,
    intent: "video",
    // Mirror the snap path: when the record was triggered from the
    // Library's own button, content-protect the Library out of the
    // frozen snapshot so it isn't part of the recording (the user
    // clicked a control ON it — they didn't mean to record it). A
    // hotkey or tray trigger passes an empty list and leaves the
    // Library as a valid target.
    protectWindowIds,
    // Seed the selector's cursor toggle from the persisted default.
    cursorDefault: settings.recording.videoCaptureCursor,
    hudStyle: settings.recording.selectorHud,
    // Seed the source chips the same way. This is the first path that
    // makes `recording.includeMicrophone` / `.includeSystemAudio`
    // reachable from a renderer at all — before the chips they were
    // read here and never shown, so nothing in the app could tell the
    // user whether their recording had audio.
    // Gated on the backend's own capability table, not on the persisted
    // setting alone. `guardRecordingAttempt` rejects the whole take when a
    // non-darwin backend is handed either source, so offering the chips
    // there advertised a control whose only outcome was a failed
    // recording — worse than the pre-chip behavior, where the same
    // setting was simply ignored end-to-end. protocol.ts states the rule:
    // unsupported controls are omitted, not rendered as if they might work.
    cameraOffered: recordingSources.webcam,
    devicesDefault: {
      microphone: settings.recording.microphoneDevice,
      camera: settings.recording.cameraDevice
    },
    ...(recordingSources.microphone || recordingSources.systemAudio
      ? {
          sourcesDefault: {
            microphone: recordingSources.microphone && settings.recording.includeMicrophone,
            systemAudio: recordingSources.systemAudio && settings.recording.includeSystemAudio
          }
        }
      : {})
  });
  if (!selection.ok) {
    await finishSelectorCancellation(selection);
    return;
  }
  // Everything from here is shared with Quick Capture's Record
  // choice — see record-from-selection.ts. The continuation owns
  // selector teardown and the snapshot release from this point on.
  await startRecordingFromSelection(selection, settings.recording);
}

/**
 * Protocol resolver. captureSourcePath wired in Phase 1.3, cacheFile
 * wired in Phase 1.6 to the render coordinator.
 *
 * NOTE: do not "optimize" captureSourcePath with a captureId→path
 * memo. It was tried and reverted for two reasons. (1) Correctness:
 * a memo that trusts a cached path after an fs probe stops consulting
 * the DB, so a capture whose row was hard-deleted while its file
 * survived (library:purge removes files best-effort and drops the row
 * even when the rm fails) keeps serving bytes instead of 404ing.
 * (2) It isn't faster: the probe has to be async fs, which goes
 * through the libuv threadpool at ~8µs, while the resolve it replaces
 * is ~1.6µs — a cached prepared-statement point lookup (~0.8µs, see
 * prepare-cached.ts) plus the existsSync inside ensureEffectiveSrcPath
 * (~0.8µs). The DB lookup is not the expensive part of this path.
 */
const protocolResolver: ProtocolResolver = {
  async captureSourcePath(captureId) {
    const record = getCaptureById(captureId);
    if (record === null) {
      return null;
    }
    // Soft-deleted records resolve through their trash file
    // (`<userData>/.trash/<id>.png`) so the Trash view's thumbnails +
    // Focus image keep working — the user can see what they're about
    // to restore or permanently delete. Bundle-backed live captures
    // lazy-extract source.png from the bundle if the per-capture
    // cache file has been wiped (Storage → Clear/Trim, manual rm).
    return await ensureEffectiveSrcPath(record);
  },
  async sourceBytesPath(captureId, sha256) {
    const record = getCaptureById(captureId);
    if (record === null) {
      return null;
    }
    return await ensureLayerSourcePath(record, sha256);
  },
  async cacheFile(req) {
    return resolveCacheFile(req);
  },
  async videoAssetPath(captureId, asset) {
    // Serve-only: the asset name is whitelisted by the URL parser and
    // the directory is the per-capture render-cache dir, so a plain
    // join is safe. Extraction happens in `video:frames` / `video:audio`.
    const filePath = join(videoAssetDir(captureId), asset);
    try {
      await access(filePath);
      return filePath;
    } catch {
      return null;
    }
  },
  async appIconPath(bundleId) {
    return getAppIconPath(bundleId);
  },
  async sizzleOutputPath(projectId) {
    const project = await getSizzleStore().get(projectId);
    if (project?.outputPath === null || project?.outputPath === undefined) {
      return null;
    }
    try {
      await access(project.outputPath);
      return project.outputPath;
    } catch {
      return null;
    }
  }
};

const log = getMainLogger("pwrsnap:bootstrap");
const ASSET_FILENAME_MAINTENANCE_BOOT_DELAY_MS = 2_000;
// Boot-deferred spawn-heavy probe. It used to fire during the
// window-shown→first-paint gap and competed with renderer startup
// (startup profiling, 2026-06). 4s lands it after the library has
// painted content on every machine we measured, while still finishing
// long before a user typically reaches the surfaces it warms up.
//
// E2E keeps the pre-deferral timing (probe dispatched inline at the
// baseline call site — see the dispatch below): the Windows tray
// popover specs measure popover size/visibility in the first seconds
// after launch, and moving the probe's main-thread-blocking spawn
// churn from boot into that window made them flake (PR #238 CI). E2E
// never asserts on probe timing itself, so baseline parity is the
// stable choice there.
//
// ACP agents are NOT warmed at boot: an agent process starts only when
// something actually routes to it (pooled acquire in acp-agent-pool.ts)
// and is then retained until quit. A session that never invokes an
// agent spawns zero agent processes.
const STARTUP_CODEX_PROBE_DELAY_MS = 4_000;

async function runBootGc(): Promise<void> {
  // Tmp file orphans first — cheap, no DB.
  await sweepStaleTempFiles();
  // Trash sweep — hard-delete captures whose deleted_at exceeded
  // retention; cascading delete also drops their render_cache rows.
  const expired = listExpiredTrash(14);
  if (expired.length > 0) {
    log.info("gc: hard-deleting expired captures", { count: expired.length });
    // Sweep both layouts: legacy <id>.png flat trash files, and
    // bundle-pair <id>/ directories. Both are best-effort; either
    // one missing for a given id is fine.
    await Promise.allSettled([sweepTrash(expired), sweepBundleTrash(expired)]);
    gcHardDeleteCaptures(expired);
  }
}

function scheduleAssetFilenameMaintenance(): void {
  // Profiling runs execute against a CLONED userData dir, but capture
  // bundles live OUTSIDE userData (~/Documents/PwrSnap) — letting the
  // clone rename real bundle files would desync the real install's DB.
  // Skip all mutating boot maintenance under the profiling flag.
  if (startupProfilingEnabled()) {
    markStartup("main: asset filename maintenance SKIPPED (profiling run)");
    return;
  }
  setTimeout(() => {
    void runBundleFilenameMaintenanceOnBoot()
      .then(() => runVideoFilenameMaintenanceOnBoot())
      .catch((err: unknown) => {
        log.warn("asset filename maintenance failed", {
          message: err instanceof Error ? err.message : String(err)
        });
      });
  }, ASSET_FILENAME_MAINTENANCE_BOOT_DELAY_MS);
}

function shouldPreWarmRegionSelector(): boolean {
  return !(isE2E && process.env.PWRSNAP_E2E_SKIP_REGION_PREWARM === "1");
}

function scheduleDarwinRegionSelectorPreWarm(): void {
  if (!shouldPreWarmRegionSelector()) return;
  setTimeout(() => {
    preWarmRegionSelector();
  }, 0);
}

/**
 * Log lines that say where a quit stopped. A quit has stalled with every
 * window gone and nothing logged: the second before-quit pass tore the
 * helper windows down, the Library closed, and will-quit never fired.
 * The cause was not a window still closing: the retried app.quit() ran
 * nested inside the first, deferred pass, which then reset Electron's
 * `is_quitting_` (quit-retry.ts). These lines are what showed it.
 *
 * Registered after the transient-window teardown, so the list on each
 * pass is what the close pass will have to close. Windows are named by
 * their title and `#stage=` hash, never by URL: in `pnpm dev` the URL is
 * `http://localhost:<port>/…`, and a terminal turns that into a link that
 * opens the page in the user's browser.
 */
const QUIT_STALL_REPORT_MS = 5_000;

function pageOf(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.hash !== "") return url.hash;
    return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "file:"
      ? "(library)"
      : url.protocol;
  } catch {
    return "(none)";
  }
}

function installQuitDiagnostics(): void {
  const log = getMainLogger("pwrsnap:quit");
  let quitting = false;
  let stallTimer: ReturnType<typeof setTimeout> | null = null;
  const describe = (window: BrowserWindow) => ({
    id: window.id,
    title: window.getTitle(),
    page: window.webContents.isDestroyed() ? "(destroyed)" : pageOf(window.webContents.getURL())
  });
  // Everything Electron still holds, including what BrowserWindow's own
  // list no longer reports.
  const reportStall = (): void => {
    stallTimer = null;
    log.warn("quit stalled: no will-quit since the last before-quit", {
      waitedMs: QUIT_STALL_REPORT_MS,
      baseWindows: BaseWindow.getAllWindows().map((window) => ({
        id: window.id,
        title: window.getTitle(),
        destroyed: window.isDestroyed(),
        visible: window.isVisible(),
        browser: window instanceof BrowserWindow
      })),
      webContents: webContents.getAllWebContents().map((contents) => ({
        id: contents.id,
        type: contents.getType(),
        page: contents.isDestroyed() ? "(destroyed)" : pageOf(contents.getURL())
      }))
    });
  };
  app.on("before-quit", () => {
    quitting = true;
    log.info("quit requested", { windows: BrowserWindow.getAllWindows().map(describe) });
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = setTimeout(reportStall, QUIT_STALL_REPORT_MS);
    stallTimer.unref();
  });
  app.on("browser-window-created", (_event, window) => {
    if (!quitting) return;
    log.warn("window created during quit", { ...describe(window), stack: new Error().stack });
  });
  app.on("will-quit", () => {
    if (stallTimer !== null) clearTimeout(stallTimer);
    stallTimer = null;
    log.info("will-quit");
  });
}

function logSharpWasmSteerDecision(): void {
  const decision = sharpWasmSteerDecision;
  if (decision.kind === "steered") {
    log.info("sharp: using the WebAssembly build (Electron on Linux)", {
      wasmBinding: decision.wasmBinding
    });
  } else if (decision.kind === "wasm-unavailable") {
    // Native sharp in Electron on Linux crashes main with SIGTRAP. This is
    // the line that explains a crash after an install without the package.
    log.warn("sharp: @img/sharp-wasm32 is not installed; using the native addon, which can crash Electron on Linux", {
      reason: decision.reason
    });
  }
}

export function bootstrapApp(): void {
  markStartup("main: bootstrapApp begin");
  initializeMainLogger();
  logSharpWasmSteerDecision();
  installTerminalSignalShutdown();
  // Install first: a Sizzle save may defer the initial before-quit pass.
  // Transient teardown skips that pass and runs on the resumed app.quit().
  installSizzleQuitBarrier(app);
  let diagnosticsQuitDeferred = false;
  const diagnosticsShutdown = createDiagnosticsShutdown({
    stop: async () => {
      // Flush every target concurrently; one failure must not cut off another.
      const results = await Promise.allSettled([
        stopHotCpuProfilers(),
        shutdownContentTrace()
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    },
    resumeQuit: () => app.quit(),
    warn: (message) => getMainLogger("pwrsnap:bootstrap").warn(message),
    // Only a running hot-CPU profiler or an armed trace has anything to
    // save. Without one, deferring quit just to flush nothing doubled every
    // quit.
    hasPendingWork: () => hasActiveHotCpuProfilers() || isContentTraceArmed()
  });
  app.on("before-quit", (event) => {
    // Sizzle may cancel quit while asking to save. Let that decision finish.
    if (isSizzleQuitDeferred()) return;
    diagnosticsQuitDeferred = diagnosticsShutdown.beforeQuit(event);
  });
  setAppUpdateInstallHandler(
    (install) => diagnosticsShutdown.quitAndInstall(install),
    pauseRegionSelectorForUpdateClose
  );
  // The pass Electron will act on: nothing above deferred it.
  const isFinalQuitPass = (): boolean => !isSizzleQuitDeferred() && !diagnosticsQuitDeferred;
  // Electron emits before-quit before it begins closing BrowserWindows. Tear
  // down persistent transient/infrastructure windows there so they cannot
  // hold the graceful quit handshake open. The returned idempotent helper is
  // called again from will-quit as defense in depth. The Library is
  // intentionally not part of this list and follows Electron's normal close.
  const disposeTransientWindows = installTransientWindowTeardown(
    app,
    {
      disposeTray,
      disposeFloatOver,
      disposeRecordingController,
      disposeRecordingFrame,
      disposeRegionSelector,
      disposeFocusSink,
      destroyTextBakePool
    },
    { shouldDisposeOnBeforeQuit: isFinalQuitPass }
  );
  installQuitDiagnostics();
  installQuitStallRecovery(app, {
    isFinalPass: isFinalQuitPass,
    hasWindows: () => hasWindowTheUserCanSee(BaseWindow.getAllWindows()),
    log: getMainLogger("pwrsnap:quit")
  });

  // setName BEFORE the first app.getPath("userData") access — Electron
  // derives userData from the app name, and the role peek below reads
  // the settings file from that directory. (Previously set later in
  // bootstrap; every prior getPath call happened after it.)
  app.setName(APP_NAME);

  const role = resolveProcessRole({
    argv: process.argv,
    env: process.env,
    platform: process.platform,
    // The user's Settings → Experimental toggle, read synchronously —
    // role resolution can't await the settings service. Honors the E2E
    // userData override the same way the later setPath does.
    experimentalProcessSplit: peekExperimentalProcessSplit(
      process.env.PWRSNAP_USER_DATA ?? app.getPath("userData")
    )
  });
  setRuntimeProcessRole(role);
  // Before anything can purge or clear: the library needs its forwarder and
  // the agent needs the verb behind it. Registration only — the first
  // dispatch happens whenever a cleanup actually runs.
  registerDerivedCacheCleanupOwner(role);
  if (role !== "combined") {
    log.info("booting with process role", { role, pid: process.pid });
  }

  // Native application-menu accelerators run ahead of renderer DOM events.
  // Combined mode owns Settings locally; split mode must mutate the Settings
  // webContents in the library process rather than interpreting its numeric
  // BrowserWindow id inside the agent process.
  if (role === "combined") {
    hotkeyRecorderSuspension.configureInputScope(
      createHotkeyRecorderInputScope((windowId) => BrowserWindow.fromId(windowId))
    );
  } else if (role === "agent") {
    hotkeyRecorderSuspension.configureInputScope(
      createRemoteHotkeyRecorderInputScope(async (request) => {
        const dispatch = request.ignore
          ? dispatchToLibraryProcess
          : dispatchToRunningLibraryProcess;
        const result = await dispatch(
          "settings:setHotkeyRecorderInputScope",
          request,
          { principal: "bridge" }
        );
        if (!result.ok) return result;
        return {
          ok: true,
          value: {
            applied:
              typeof result.value === "object" &&
              result.value !== null &&
              (result.value as { applied?: unknown }).applied === true
          }
        };
      })
    );
  }

  // PwrSnap never hydrates the user's login shell to guess at PATH.
  // Binary discovery (codex / ACP agents) checks explicit install
  // locations plus the app's inherited PATH, and surfaces "not found"
  // in Settings → AI where the user can pin a path. Everything on the
  // capture path uses absolute paths.

  // Enable ScreenCaptureKit for window/screen capture on macOS.
  // Without this flag, Chromium / Electron may use the legacy
  // CGWindowList-based capturer for desktopCapturer.getSources —
  // which produces ON-SCREEN-RENDERING thumbnails (occlusion
  // included). With SCKit enabled, captures go through
  // WindowServer's backing-buffer pipeline, so the captured PNG
  // contains the window's actual rendered content even when
  // covered by other windows.
  //
  // Must be set BEFORE app.whenReady — Chromium reads command-line
  // flags during early init.
  if (process.platform === "darwin") {
    app.commandLine.appendSwitch(
      "enable-features",
      "ScreenCaptureKitMac,ScreenCaptureKitMacWindow,ScreenCaptureKitMacScreen,ScreenCaptureKitPickerScreen"
    );
    // E2E hermeticity, same rule as the userData / documents / home rebasing
    // below: an E2E run must not touch the developer's real login keychain.
    // See darwin-keychain-startup-policy.ts for why, and why this is
    // deliberately NOT applied to a plain `pnpm dev` run.
    if (applyDarwinKeychainStartupPolicy(app.commandLine, { platform: process.platform, isE2E })) {
      log.info("E2E: using Chromium's mock keychain; the real login keychain is untouched");
    }
  }
  applyLinuxGlobalShortcutStartup(app.commandLine);
  if (process.platform === "win32") {
    // Disable Chromium's native window occlusion calculation. The post-capture
    // float-over toast is shown (showInactive) WHILE the region selector covers
    // the screen (native fullscreen + screen-saver always-on-top). Chromium's
    // occlusion tracker marks the fully-covered transparent toast as occluded
    // and stops compositing it — and over RDP / remote sessions the occlusion
    // state doesn't reliably recompute when the toast is later raised topmost,
    // so it stays a blank/transparent rectangle (visible:true + alwaysOnTop:true
    // per the API, but never painted). Disabling the feature makes Chromium keep
    // painting regardless of cover state. Refs: electron/electron#25368, #35192
    // (occluded/remote windows render blank on Windows).
    //
    // Scope note: occlusion calculation is a global Chromium feature flag —
    // there is NO per-window / per-BrowserWindow occlusion toggle in Electron's
    // API, so this necessarily applies process-wide (the Library keeps
    // compositing while minimized/covered too). The cost is bounded: a tray app
    // with one Library window + a small toast has little to gain from occlusion
    // culling, and disabling it is the documented, widely-used workaround for
    // exactly this class of blank-window bug. The only tighter scoping would be
    // to never show the toast while occluded (defer its first show to after the
    // selector hides) — a restructure of the verified-working show choreography
    // we're deferring until it can be validated on a real Windows GUI session.
    //
    // Chromium also enables DirectXCapturer by default. WebRTC puts its DXGI
    // Desktop Duplication capturer in front of the GDI fallback, and only falls
    // back after the DirectX capturer fails. On affected Windows/RDP systems that
    // failed attempt has taken 1.6–4.1 seconds per selector snapshot. Disabling
    // DirectXCapturer at startup selects the fallback immediately. Both Windows
    // workarounds share one disable-features switch because Chromium treats it as
    // a comma-separated feature list.
    const disabledFeatures = applyWindowsChromiumStartupFeaturePolicy(
      app.commandLine
    );
    log.info("configured Windows Chromium screen capture fallback", {
      backend: "GDI",
      disabledFeatures
    });
  }
  if (isE2E && process.platform === "linux") {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch("disable-gpu");
  }
  // Opt-in software rendering for virtualized macOS E2E (see
  // docs/solutions/2026-08-01-vm-e2e-window-visibility-flakes.md). Some
  // virtual GPU drivers reset under sustained Electron GPU submissions,
  // delaying first paint or destabilizing the guest. Software rendering
  // avoids that class of failure. Env-gated so other E2E keeps real-GPU
  // coverage.
  if (isE2E && process.env.PWRSNAP_E2E_DISABLE_GPU === "1") {
    app.disableHardwareAcceleration();
    app.commandLine.appendSwitch("disable-gpu");
    // Hardware video codec init can leak guest kernel objects on some
    // virtualized macOS environments. Once resource creation wedges,
    // subsequent helpers hang at birth and app exit blocks waiting for
    // them — the +6s/spec teardown cliff.
    // disableHardwareAcceleration()/disable-gpu do NOT cover media
    // codecs, so disable them explicitly. See
    // docs/solutions/2026-08-03-e2e-teardown-login-shell-hang.md.
    app.commandLine.appendSwitch("disable-accelerated-video-decode");
    app.commandLine.appendSwitch("disable-accelerated-video-encode");
  }
  app.commandLine.appendSwitch("disk-cache-size", String(CHROMIUM_DISK_CACHE_LIMIT_BYTES));

  // open-file MUST be registered before the single-instance lock and
  // before `app.whenReady()` resolves. macOS can fire it during cold
  // start with the path the user double-clicked in Finder. If this
  // process loses the single-instance lock, those queued paths are
  // forwarded to the already-running instance via Electron's
  // `additionalData` handoff below.
  wireOpenFileHandler();

  // Single-instance lock. Without this, electron-vite hot-reloads
  // and crashed-but-orphaned dev runs accumulate parallel app
  // instances — both tray icons, both global shortcuts, both
  // alwaysOnTop region-selector windows fighting for clicks. The
  // first instance acquires the lock; subsequent processes find an
  // existing app, focus its main window, and exit immediately.
  //
  // The library role never takes the lock: it's a supervised child of
  // the agent (which holds it), not a user-launched instance.
  if (!isE2E && role !== "library") {
    const gotLock = app.requestSingleInstanceLock(singleInstanceOpenFileHandoffData());
    if (!gotLock) {
      // Finder may deliver macOS's open-file event just after the
      // losing process asks for the single-instance lock. Stay alive
      // briefly as a forward-only stub so that event can still be
      // relayed to the primary/dev instance before this process exits.
      enableOpenFileForwardingToPrimary();
      markQueuedOpenFilesForwarded();
      forwardQueuedOpenFilesToPrimary();
      setTimeout(() => {
        forwardQueuedOpenFilesToPrimary();
        app.quit();
      }, 350);
      return;
    }
    app.on("second-instance", (_event, argv, _workingDirectory, additionalData) => {
      // Another `pnpm dev` (or another launch of the .app) tried to
      // start. Raise (or recreate) the library singleton so the user
      // gets the window they were trying to launch.
      if (role === "agent") {
        // Split mode: the library window lives in the supervised child.
        // library:focus spawns it on demand and raises the singleton.
        void dispatchToLibraryProcess("library:focus", {}, { principal: "bridge" });
        handleSecondInstanceArgv(argv, additionalData);
        return;
      }
      // Same rule as a Dock click: the window the user was last in, with
      // the Library as the fallback (app-window-focus-order.ts).
      raiseWindowForAppActivate();
      // If the second instance was launched with a file path, route it
      // to the open-file pipeline. Paths can come from argv (CLI /
      // drag-to-Dock) or from the losing process's open-file queue
      // via Electron's additionalData handoff (Finder double-click of
      // the installed app while a dev build owns the lock).
      handleSecondInstanceArgv(argv, additionalData);
    });
  }

  // Privileged schemes MUST be registered before app is ready.
  registerSchemesAsPrivileged();

  // (app.setName moved to the top of bootstrap — the role peek needs
  // the correct userData path.)

  // E2E isolation: each Playwright launch sets PWRSNAP_USER_DATA to
  // an isolated tmpdir so SQLite, captures dir, cache dir, and trash
  // all live in a throwaway location — no contamination between
  // specs and no risk of the suite writing into the developer's real
  // PwrSnap install. We can't rely on HOME alone because Electron
  // caches the userData path early using the binary's bundle name
  // ("Electron" under Playwright), which mangles the layout.
  const customUserData = process.env.PWRSNAP_USER_DATA;
  if (customUserData !== undefined && customUserData.length > 0) {
    app.setPath("userData", customUserData);
    if (isE2E) {
      // `getCapturesRoot()` composes from app.getPath("documents"),
      // which macOS/Windows resolve via the OS user profile — NOT the
      // fixture's HOME override. Without this rebase every E2E launch
      // reads (and storage scans walk) the developer's real
      // ~/Documents/PwrSnap: a hermeticity hole, and slow enough on a
      // library of real captures to destabilize timing-sensitive
      // specs. E2E-gated so profiling runs on a cloned userData
      // (PWRSNAP_USER_DATA without PWRSNAP_E2E) keep observing the
      // real captures library, which is their whole point.
      app.setPath("documents", join(customUserData, "Documents"));
      // Reel imports and full exports must be as isolated as captures.
      app.setPath("videos", join(customUserData, "Movies"));
      // The sticky permission-denial fallback writes to `~/PwrSnap`.
      // HOME is already overridden by the fixture, but setting Electron's
      // resolved path explicitly closes any platform caching gap that could
      // otherwise send an E2E fallback to the host's real home directory.
      app.setPath("home", customUserData);
    }
  }

  // Two-process split: the agent and library are separate Chromium
  // browser processes that share one `userData`. Chromium's per-profile
  // storage (the Local Storage LevelDB, HTTP cache, GPUCache) assumes a
  // single browser process per profile dir and guards it with on-disk
  // locks. With both processes pointed at the same default location,
  // the library (second to start) BLOCKS for ~3s on its first
  // `localStorage` access — the agent's renderers grabbed the Local
  // Storage lock first. That was the black-frame cold open: the
  // Library window painted its background immediately but React's first
  // render stalled inside `useAppearanceSync → readCachedAppearance`
  // (the first localStorage touch) until the lock timed out.
  //
  // Fix: relocate ONLY the library's session storage to a subdirectory.
  // `userData` stays shared, so the SQLite DB, captures, and settings
  // (all resolved from `userData` in persistence/paths.ts) remain a
  // single shared store; custom protocols stay on the default session.
  // The agent keeps the default location (it's the always-resident
  // primary). The relocated localStorage only holds the redundant
  // first-paint theme cache, so nothing of value is "lost" by isolating
  // it. macOS-only by construction — the library role exists only in
  // the split, which is darwin-only.
  if (role === "library") {
    // app.getPath("userData") already reflects the override applied
    // just above (when present), so this is the final shared root.
    app.setPath("sessionData", join(app.getPath("userData"), "library-session"));
  }

  // Linux: a desktop Chromium does not recognize gets the `basic_text`
  // secret store, where DesktopSecretStore refuses to write. Append the real
  // store a previous launch found on the session bus. Chromium reads
  // --password-store during early init, so this has to happen here, before
  // ready, and after the userData override above. See linux-password-store.ts.
  const hasPasswordStoreSwitch = app.commandLine.hasSwitch("password-store");
  const rememberedLinuxPasswordStore = applyRememberedLinuxPasswordStore({
    platform: process.platform,
    isE2E,
    hasPasswordStoreSwitch,
    env: process.env,
    userDataDir: app.getPath("userData"),
    appendSwitch: (store) => {
      app.commandLine.appendSwitch("password-store", store);
    }
  });
  if (rememberedLinuxPasswordStore !== undefined) {
    log.info("linux secret store selected before ready", { store: rememberedLinuxPasswordStore });
  }

  app.whenReady().then(async () => {
    installSystemShutdown();
    // Before any window loads. Electron's no-handler default GRANTS
    // every permission a renderer asks for; this denies by default and
    // allows only `media` (the selector's level meter + camera preview)
    // and sanitized clipboard writes, and only from a PwrSnap-loaded
    // page. See media-permissions.ts for why both hooks are installed.
    installMediaPermissionPolicy();
    // Same seam, same reason: `web-contents-created` is not replayed, so
    // this has to be armed before the first window exists. Denies every
    // `window.open` (what a middle-click or cmd-click on a link becomes)
    // and every navigation away from PwrSnap's own content, routing an
    // allowlisted https URL to the user's browser instead.
    installNavigationGuard();

    // With renderer policies armed, startup can wait for secret storage.
    // A process on `basic_text` can restart once with a discoverable secret
    // service. Reads only the selected backend name, never the keyring.
    if (
      await relaunchForLinuxSecretStore({
        platform: process.platform,
        isE2E,
        argv: process.argv,
        hasPasswordStoreSwitch,
        usesDevRenderer: !app.isPackaged && process.env.ELECTRON_RENDERER_URL !== undefined,
        env: process.env,
        userDataDir: app.getPath("userData"),
        selectedStore: rememberedLinuxPasswordStore,
        backend: process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : null,
        hasStoredCiphertext: () => getDesktopSecretStore().hasStoredCiphertext(),
        relaunch: (args) => {
          // Electron 44's native binding returns a success boolean, though
          // the published declaration still says void.
          const scheduled: unknown = app.relaunch({ args });
          return scheduled === true;
        },
        exit: (code) => {
          app.exit(code);
        },
        info: (message, fields) => {
          log.info(message, fields);
        },
        warn: (message, fields) => {
          log.warn(message, fields);
        }
      })
    ) {
      return;
    }

    if (process.platform === "darwin" && (isE2E || role === "agent")) {
      // Agent role: menubar-only process — no Dock presence, ever.
      // (Phase 4 ships LSUIElement so this becomes the launch default
      // instead of a post-launch hide.)
      app.dock?.hide();
    } else {
      installDevelopmentDockIcon();
    }

    // ── Dev seeder CLI mode ───────────────────────────────────────
    // Detect `--seed=<profile>` BEFORE `openDatabase()`. The seeder's
    // first action is to wipe the data root; an early DB open would
    // place files there before the wipe ran, tripping the sentinel
    // guard ("contains data but no .pwrsnap-perf-root sentinel").
    // Production builds tree-shake the entire dev/seeder subtree out
    // — gate on `import.meta.env.DEV` (static substitution) plus a
    // runtime NODE_ENV defense-in-depth.
    if (import.meta.env.DEV && process.env.NODE_ENV !== "production") {
      const seedFlag = process.argv.find((arg) => arg.startsWith("--seed="));
      if (seedFlag !== undefined) {
        const seederModule = await import("./dev/seeder");
        // Register capture handlers so the runner can dispatch
        // `capture:ingest`. The handler body uses `getDb()` which
        // throws until `openDatabase()` runs — runner does that
        // itself, after wipe.
        registerCaptureHandlers();
        const name = seedFlag.slice("--seed=".length) as Parameters<
          typeof seederModule.runProfile
        >[0];
        const allowFlagged = process.argv.includes("--seed-stress");
        try {
          const result = await seederModule.runProfile(name, { allowFlagged });
          log.info("seed CLI run complete", result);
          app.exit(0);
        } catch (cause: unknown) {
          log.error("seed CLI run failed", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
          app.exit(1);
        }
        return; // do NOT bring up the rest of the UI
      }
    }

    // ── Normal boot ───────────────────────────────────────────────
    markStartup("main: app ready");
    // Resolve the synchronous captures-root selector BEFORE the DB,
    // migrations, accounting, or filename maintenance can ask for it. This is
    // a settings read only: it never probes Documents and therefore never
    // triggers a TCC prompt at startup.
    const storageSettingsService = getDesktopSettingsStore();
    try {
      const storageSettings = await storageSettingsService.read();
      setCapturesLocation(storageSettings.storage.capturesLocation);
      setFloatOverRecentSidebarVisible(storageSettings.recording.showRecentCaptureSidebar);
    } catch (cause) {
      log.warn("captures location: initial settings read failed; using Documents", {
        message: cause instanceof Error ? cause.message : String(cause)
      });
      setCapturesLocation("documents");
    }
    // Combined + agent roles receive local settings broadcasts here. The
    // split library receives the same update through the relayed renderer
    // event below.
    onSettingsChanged((settings) => {
      setCapturesLocation(settings.storage.capturesLocation);
      // The float-over (and its dock) lives in this process in both roles
      // that receive these broadcasts.
      setFloatOverRecentSidebarVisible(settings.recording.showRecentCaptureSidebar);
    });
    // Open the DB before anything else — cold first-INSERT cost
    // (~40ms) lands here instead of inside ⌘⇧P's <120ms budget.
    //
    // Split mode: only the agent migrates (§D6). The library opens in
    // verify mode after it and fails closed on version skew — never a
    // concurrent migration race between the two processes.
    if (role === "library") {
      try {
        await openDatabase({ migrations: "verify" });
      } catch (cause) {
        if (cause instanceof PendingMigrationsError) {
          log.error("library process: schema behind the agent", {
            pending: cause.pendingFiles
          });
          dialog.showErrorBox(
            "PwrSnap needs a relaunch",
            "The PwrSnap library is out of sync with the running agent (likely mid-update). Quit PwrSnap fully and relaunch."
          );
          app.exit(1);
          return;
        }
        throw cause;
      }
      markStartup("main: database open");
    } else {
      await openDatabase();
      markStartup("main: database open");
      const capturesLocationReconciliation = await reconcileCapturesLocationOnBoot(
        storageSettingsService
      );
      if (capturesLocationReconciliation.changed) {
        if (capturesLocationReconciliation.persisted) {
          log.warn("captures location: recovered home fallback from stored paths", {
            references: capturesLocationReconciliation.homeCaptureReferences
          });
        } else {
          log.error("captures location: using recovered home fallback for this boot only", {
            references: capturesLocationReconciliation.homeCaptureReferences,
            message:
              capturesLocationReconciliation.error instanceof Error
                ? capturesLocationReconciliation.error.message
                : String(capturesLocationReconciliation.error)
          });
        }
      }
      // Reset enrichment runs that were `queued`/`running` when the
      // owning process last died — their live abort handle didn't
      // survive the exit, so they're orphaned and would otherwise wedge
      // the DetailRail on "… is reading the snap" forever (and hide the
      // Regenerate button). Only the migrating process (agent/combined)
      // does this; the library opens read-only in verify mode.
      const orphanedRuns = failOrphanedRunsOnBoot();
      if (orphanedRuns > 0) {
        log.info("reset orphaned enrichment runs on boot", { count: orphanedRuns });
      }
      // Rows whose base hash no layer uses (the late-May v1→v2 sweep
      // re-encoded some sources) can never re-extract their source, so
      // enrichment, export and duplicate fail on them. Database only.
      try {
        const repairedBaseSources = repairBaseSourceDriftOnBoot();
        if (repairedBaseSources > 0) {
          log.info("repaired drifted base source hashes on boot", { count: repairedBaseSources });
        }
      } catch (cause) {
        log.warn("base source drift repair failed; sources re-extract lazily", {
          message: cause instanceof Error ? cause.message : String(cause)
        });
      }
      await migrateLegacyCaptureSources();
      markStartup("main: legacy source migration done");
      // Source migration repairs durable paths and must finish before reads.
      // Render derivatives rebuild on demand; their migration must not hold
      // handlers, hotkeys or the Library behind an entire cache-tree walk.
      // Start it before exposing handlers so its synchronous admission gate
      // orders later Clear/Trim/purge requests after this work. Skip this
      // optional work for profiling; the split Library only verifies.
      if (!startupProfilingEnabled()) {
        void migrateLegacyRenderCache()
          .then(() => markStartup("main: legacy render-cache migration done"))
          .catch((cause: unknown) => {
            log.warn("legacy render-cache migration failed; derivatives will rebuild on demand", {
              message: cause instanceof Error ? cause.message : String(cause)
            });
          });
      }
    }
    if (role === "library") {
      // The persisted developer-mode flag normally reaches the menu via
      // wireHotkeyRegistrations (agent/combined only). The library does
      // a read-only peek at the settings file for it — reads are fine
      // under §D8; writes stay funneled through the agent. Live toggles
      // while the library is open arrive via the relayed settings event
      // wired below; this boot peek covers the persisted flag.
      installApplicationMenu();
      void getDesktopSettingsStore()
        .read()
        .then((settings) => {
          if (settings.general.developerMode !== lastKnownDeveloperMode) {
            installApplicationMenu(settings.general.developerMode);
          }
        })
        .catch(() => undefined);
    } else {
      installApplicationMenu();
    }
    // Custom title-bar menu bar: lets the renderer pop the real native
    // submenus. Both platforms that hide the native title bar need it —
    // Windows because the menu lived in the bar `titleBarStyle: "hidden"`
    // removed, Linux because a frameless window never builds a menu bar at
    // all. No-op surface on macOS, which keeps the system menu bar and where
    // the renderer mounts no bar of its own.
    if (role !== "agent") {
      wireAppMenuBridge();
      wireWindowMenuRefresh();
      installAppWindowFocusTracking();
    }
    // The other half of a renderer-painted Linux strip: minimize / maximize /
    // close, which no OS API provides for a frameless window there.
    //
    // NOT gated on role, unlike the menu bridge above. The local-agent consent
    // window spreads `platformWindowChrome()` — so it is frameless on Linux and
    // paints its own caption buttons — and it is built by the AGENT process
    // (`role !== "library"`, where the consent broker lives). Gating this the
    // same way as the menu bridge left that window in split mode with no OS
    // frame and three dead buttons: nothing could close it. Registered on every
    // platform and every role; the channels are inert where nothing calls them,
    // and the bridge itself refuses any window that is not a chrome window.
    wireWindowControlsBridge();
    // Every window, whoever opens it — including any added later. The renderer
    // draws two things from the maximize state on Linux (the caption glyph and
    // the hairline standing in for the border a frameless window is not given),
    // and the window manager changes it behind our back.
    app.on("browser-window-created", (_event, window) => {
      trackWindowFrameState(window);
    });
    // Another app's copy is listed by the time the user can open File.
    // Types only; see refreshPasteFromClipboardMenu.
    if (isMac) app.on("did-become-active", refreshPasteFromClipboardMenu);
    // Issue #139 — wire the menu refresh + renderer broadcast to OUR
    // clipboard writes. menu-will-show alone was insufficient on macOS;
    // the in-app "Copy MED" flow now updates the menu state at write
    // time. Listeners outlive the menu (re-set on developerMode change
    // via installApplicationMenu), so this single subscribe survives
    // every menu rebuild.
    clipboardEvents.on("changed", () => {
      refreshPasteFromClipboardMenu();
      for (const win of BrowserWindow.getAllWindows()) {
        if (win.isDestroyed()) continue;
        win.webContents.send(EVENT_CHANNELS.clipboardChanged, {});
      }
      relayRendererEventToPeer(EVENT_CHANNELS.clipboardChanged, {});
    });
    installProtocolHandlers(protocolResolver);
    // ── Command registration, by role (§D4) ───────────────────────
    // Combined registers everything on one bus — the pre-split shape.
    // In split mode each command lives in exactly one process and the
    // bus forwarder (installed below) carries the peer-owned names
    // across the bridge. The grouping must agree with command-routing.ts;
    // the routing tests pin the contentious assignments.
    registerAppCommonHandlers();
    registerRendererErrorHandler();
    if (role !== "agent") {
      registerHotkeyRecorderInputScopeHandler(findSettingsWindow);
    }
    // Library DATA verbs register in every role: the agent's tray and
    // float-over read + mutate captures locally against the shared WAL
    // DB — a tray preview must never resurrect the library process.
    registerLibraryDataHandlers();
    if (role !== "library") {
      // Agent half: capture surface, recording, clipboard, float-over,
      // settings + secrets substrate, AI enrichment + discovery, updater.
      registerSettingsDataHandlers({
        readLocalAgentMcpListenerStatus: () =>
          localAgentMcpLifecycle?.getStatus() ?? { state: "off" },
        readLocalAgentHttpUrl: () => localAgentMcpLifecycle?.httpUrl(),
        bootstrapLocalAgentHttp: async (signal) => {
          if (!localAgentMcpLifecycle) throw new Error("Open PwrSnap and enable Local agents first");
          return localAgentMcpLifecycle.bootstrapHttp(signal);
        },
        shortcutPlatform,
        ...(!isE2E && !startupProfilingEnabled()
          ? { hotkeyRegistrationManager }
          : {})
      });
      // CPU capture follows settings even when this instance skips global
      // hotkeys. In split mode the Library receives its own relayed update.
      onSettingsChanged((settings) => {
        syncHotCpuProfilersFromSettings("settings-changed", settings);
      });
      const { service: settingsService } = getDesktopSettingsServices();
      registerHotkeyRecorderSuspensionHandlers(
        hotkeyRecorderSuspension,
        {
          withSerializedSettings: (operation) =>
            settingsService.withSerializedSettings(operation),
          registrationManager:
            !isE2E && !startupProfilingEnabled()
              ? hotkeyRegistrationManager
              : null
        },
        (windowId, documentId) => {
          return isLiveSettingsHotkeyRecorderOwner(
            findSettingsWindow(),
            windowId,
            documentId
          );
        }
      );
      registerCaptureStorageHandlers();
      registerChatgptPlanHandlers();
      registerEnrichmentRepairHandlers(productionRepairDeps(registerCodexHandlers()));
      registerCodexProfileHandlers();
      registerAcpHandlers();
      // `capture:saveAs` is the one capture verb owned by the Library in
      // split mode, so its sheet can be attached to the invoking window.
      // Combined mode still registers everything locally.
      registerCaptureHandlers({ includeSaveAs: role === "combined" });
      registerClipboardHandlers();
      registerFloatOverHandlers();
      registerRecordingHandlers({ includeSaveExport: role === "combined" });
      registerBurstHandlers();
      registerSizzleTimelineRenderHandlers();
      // Renderer-dispatchable entry into the interactive video-record
      // flow (selector → recording:start), used by the tray's Record
      // button and the Library's Video chip. The `videoCapture` global
      // hotkey calls `runInteractiveRecord()` directly. `runInteractiveRecord`
      // and `librarySourceWindowIds` are injected because the registrar
      // lives in its own module (so the wiring is unit-testable) while
      // its dependencies live here / in capture-handlers. The latter
      // applies the same Library-protection rule as `capture:interactive`:
      // a record triggered from the Library's own button keeps the
      // Library out of the frozen snapshot; tray / hotkey triggers
      // resolve to an empty list and leave it as a valid target.
      registerCaptureVideoHandler(runInteractiveRecord, librarySourceWindowIds);
      registerAppUpdateHandlers();
      // Startup Codex readiness probe — deferred past the library's first
      // contentful paint (#238). The probe's `codex` process spawns
      // (~0.9s) otherwise land in the window-shown→first-paint gap,
      // stalling the main thread in ~100ms chunks. Enabled Codex surfaces
      // then reconcile defaults against the live catalog. On-demand model
      // pickers and enrichment use the same policy. E2E skips the boot probe
      // entirely: each spec
      // launches a fresh app, so probing the host's real Codex install on
      // every launch adds unrelated child-process work and makes ordinary
      // specs depend on the runner's installed Codex state. The discovery E2E
      // dispatches the command explicitly with
      // `force: true`; settings-handlers suppresses non-forced renderer mount
      // probes under E2E so they cannot refill the intentionally empty cache.
      // Agent/combined only — codex is agent-owned.
      const dispatchStartupCodexProbe = (): void => {
        void bus
          // Automatic startup refresh participates in the same provider
          // publication as renderer mounts. If Library/Float-Over already
          // populated it, this is an in-memory read rather than a second scan.
          .dispatch("settings:refreshCodexDiscovery", { force: false }, { principal: "ipc" })
          .then(async (result) => {
            if (!result.ok) {
              log.warn("startup Codex readiness probe failed", {
                code: result.error.code,
                message: result.error.message
              });
            }
            if (result.ok && result.value.resolvedPath !== null) {
              const settings = await bus.dispatch("settings:read", {}, { principal: "ipc" });
              // List the catalog only when a saved Codex default can migrate;
              // an up-to-date install pays nothing at boot.
              if (settings.ok && settings.value.ai.enabled &&
                  hasObsoleteCodexDefaults(settings.value)) {
                await bus.dispatch("codex:models", {}, { principal: "ipc" });
              }
            }
          });
      };
      if (!isE2E) {
        setTimeout(dispatchStartupCodexProbe, STARTUP_CODEX_PROBE_DELAY_MS).unref();
      }
    }
    if (role !== "agent") {
      // Library half: the windows and everything that renders, edits,
      // or organizes captures inside them — chat surfaces included.
      // Save As runs here too: the native sheet must be parented to the
      // Library BrowserWindow that initiated the bridged capture command.
      if (role === "library") {
        registerCaptureSaveAsHandler();
        registerVideoSaveExportHandler();
      }
      registerSettingsWindowHandlers();
      registerAppWindowHandlers();
      registerDiagnosticsHandlers();
      registerLogsHandlers();
      registerLibraryChatHandlers();
      registerSizzleChatHandlers();
      registerLibraryWindowHandlers();
      registerStorageHandlers();
      registerLayersHandlers();
      registerRenderHandlers();
      registerEditorHandlers();
      registerSizzleHandlers();
      registerCartHandlers();
    }
    if (role !== "library") {
      localAgentConsentBroker = new LocalAgentConsentBroker({
        readGrants: () => getLocalAgentGrantService().list(),
        readRoles: () => getLocalAgentGrantService().listRoles()
      });
      registerLocalAgentConsentHandlers(localAgentConsentBroker);
    }
    // Wire the floating recording HUD so it appears whenever the
    // recording service is non-idle. Has to be installed AFTER the
    // BrowserWindow + handler plumbing because the controller creates
    // a BrowserWindow on the first state transition.
    if (role !== "library") {
      installRecordingController();
      // Region frame — same install gate and the same reason: it
      // creates a BrowserWindow on the first non-idle transition.
      installRecordingFrame();
    }
    // Dev seeder — gated on DEV at static-substitution time + a
    // belt-and-suspenders runtime NODE_ENV check. Production builds
    // tree-shake the entire `dev/seeder` subtree out of the bundle.
    // (Tray menu only here; the CLI-flag path is handled earlier.)
    if (role === "combined" && import.meta.env.DEV && process.env.NODE_ENV !== "production") {
      const { registerDevSeeder } = await import("./dev/seeder");
      registerDevSeeder();
    }
    // export-handler.ts re-registers `library:export` over the
    // not-implemented stub from library-handlers.ts. Order matters.
    if (role !== "agent") {
      registerExportHandler();
    }
    bus.installLocalAgentAuthorizer((clientId) =>
      getLocalAgentGrantService().authorizeClient(clientId)
    );
    registerIpcDispatcher();
    markStartup("main: handlers registered");
    // ── Cross-process bridge wiring (split mode only, §D2/§D4) ─────
    // After ALL local handlers are registered: the library's connect
    // doubles as its readiness hello, and the forwarders must never
    // shadow a local registration.
    if (role === "agent") {
      bus.installRemoteForwarder({
        canForward: (name) => peerOwnsCommand("agent", name),
        forward: (name, req, context) => dispatchToLibraryProcess(name, req, context)
      });
      installRendererEventForwarder(forwardRendererEventToLibrary);
      installCancellationForwarder(forwardCancellationToLibrary);
    } else if (role === "library") {
      connectAgentBridge();
      bus.installRemoteForwarder({
        canForward: (name) => isAgentBridgeConnected() && peerOwnsCommand("library", name),
        forward: (name, req, context) =>
          dispatchToAgentProcess(
            name,
            req,
            attestSettingsHotkeyRecorderOwnerForBridge(
              name,
              context,
              findSettingsWindow()
            )
          )
      });
      installRendererEventForwarder(forwardRendererEventToAgent);
      installCancellationForwarder(forwardCancellationToAgent);
      // Live settings reactions in the library's MAIN process: the
      // agent owns the settings substrate, so changes arrive here as
      // relayed renderer events — the menu's developer-mode items must
      // track them without a relaunch (the boot-time file peek above
      // only covers the persisted state).
      onRelayedRendererEvent(EVENT_CHANNELS.settingsChanged, (payload) => {
        const settings = (payload as SettingsChangedEvent).settings;
        // Keep the split library's process-local store in lockstep with the
        // agent-owned writer. BrowserWindow appearance/menu construction is
        // synchronous and reads this snapshot; the bridge event is the
        // explicit cross-process invalidation boundary.
        getDesktopSettingsStore().adoptTrustedPeerSnapshot(settings);
        setCapturesLocation(settings.storage.capturesLocation);
        if (settings.general.developerMode !== lastKnownDeveloperMode) {
          installApplicationMenu(settings.general.developerMode);
        }
        syncHotCpuProfilersFromSettings("settings-changed", settings);
      });
      onRelayedRendererEvent(
        SETTINGS_DISCOVERY_PUBLICATION_CHANNEL,
        (payload) => {
          // Settings Refresh runs in the agent process. Publish its already-
          // computed provider state into Library's local runtime resolver;
          // adoption validates dependency fingerprints and never probes.
          getDesktopSettingsStore().adoptTrustedPeerDiscoveryPublication(payload);
        }
      );
    }
    installCodexCompatibilityEventBridge();
    if (!isE2E && role !== "library") {
      installTray();
      markStartup("main: tray installed");
    }
    // Focus-sink: an invisible 1×1 floating-level panel that absorbs
    // Cocoa's next-key-window cascade when the tray popover hides.
    // Without it, Cocoa picks the Library as next-key and raises
    // (un-minimizes) it. See focus-sink.ts for the full rationale.
    // It is macOS-only by design; Linux/Xvfb does not have Cocoa's
    // cascade behavior, and hidden panel windows are unstable there.
    //
    // Combined-only: in split mode neither process needs it — the
    // agent has no Library window for the cascade to land on, and the
    // library has no floating panels to cascade from. (Phase 4 deletes
    // it outright.)
    if (process.platform === "darwin" && role === "combined") {
      installFocusSink();
    }
    if (process.platform !== "darwin" && role !== "library" && shouldPreWarmRegionSelector()) {
      preWarmRegionSelector();
    }
    if (!isE2E && role !== "library" && !startupProfilingEnabled()) {
      // Capture/region/window/video are dynamically registered from
      // settings + rebind on change.
      //
      // Profiling runs (PWRSNAP_STARTUP_PROFILE=1) NEVER register
      // global hotkeys: a profiling instance typically runs against a
      // cloned userData while the user keeps working, and if it grabs
      // the system-wide capture accelerators it steals the user's real
      // captures into the throwaway clone DB. This happened on
      // 2026-06-12 (capture recovered by hand-copying rows back); the
      // guard makes profiling runs passive observers.
      void wireHotkeyRegistrations();
      // Sync OS login-item registration to `general.launchAtLogin`
      // (boot reconcile + follow settings writes). E2E must never
      // touch the host's real startup items; the module also
      // self-skips there as defense in depth. Profiling runs skip it
      // for the same reason as the hotkey guard above — a profiling
      // instance must not mutate the host's real OS login items.
      void installLaunchAtLoginSync();
    } else if (startupProfilingEnabled()) {
      markStartup("main: global hotkeys SKIPPED (profiling run)");
    }
    // App-global main-process hot-CPU monitor. Installed here, before
    // any window decision, because two boot paths never create a
    // Library window: a login-item launch stays tray-only, and in split
    // mode the Library lives in a child process — hanging this off
    // `createMainWindow` would leave the main process (tray, hotkeys,
    // capture pipeline) unmonitored in exactly those cases. Settings-
    // gated and off by default, so this is inert until armed.
    installMainProcessHotCpuMonitor();
    // Multi-process Chrome trace harness (PWRSNAP_TRACE=1). Inert
    // without the env var; when armed it only installs a SIGUSR2
    // listener, so an unarmed build pays nothing. Installed next to the
    // hot-CPU monitor because the two answer halves of the same
    // question: which process is hot, and what that process is doing.
    installContentTraceHook();
    markStartup("main: createMainWindow begin");
    if (wasLaunchedAtLogin()) {
      // Login-item boot is background-only: the tray owns the session
      // and the Library stays closed until the user asks for it (tray
      // "Open Library", Dock/Finder relaunch → `activate` /
      // `second-instance`, both of which create-on-demand). Applies to
      // BOTH combined and agent roles — a login launch never opens a
      // window. Hide the Dock icon explicitly: in combined the process
      // is Regular-policy, so without this a bare icon lingers with no
      // window behind it (the agent has no dock to hide).
      log.info("login-item launch detected — booting tray-only (no Library window)");
      if (process.platform === "darwin" && !isE2E) {
        app.dock?.hide();
      }
    } else if (role === "combined") {
      createMainWindow();
    } else if (role === "agent") {
      // Reached only on a NON-login launch (the wasLaunchedAtLogin
      // branch above already handled the tray-only login case for both
      // roles). User-initiated launch should land in the Library, like
      // double-clicking any app. The library:focus forward spawns the
      // library child; its handler shows + activates the window.
      void dispatchToLibraryProcess("library:focus", {}, { principal: "bridge" });
    }
    markStartup("main: createMainWindow returned");
    // Library role: no boot-time window here — the verb that spawned
    // this process (library:focus, settings:open, library:openInLibrary)
    // creates exactly the window the user asked for. After that the
    // process stays resident across window closes (see window-all-closed
    // below) until the user ⌘Q's it or the agent quits.
    if (process.platform === "darwin" && role !== "library") {
      scheduleDarwinRegionSelectorPreWarm();
    }
    // Drain any `.pwrsnap` paths the OS handed us during cold-start
    // (macOS `app.on('open-file')` fires before whenReady; we queue
    // and dispatch here once the DB + handlers + main window are
    // ready). For each path, looks up the capture by id and opens
    // the editor window. See open-file.ts for the resolution flow.
    // The supervised library child never receives OS open-file events;
    // the agent does, and its dispatches forward over the bridge.
    if (role !== "library") {
      // Filesystem publication and SQLite cannot share one transaction. Resume
      // any durable cross-device import intent asynchronously; import service
      // serialization makes queued OS opens wait behind this recovery pass.
      void reconcileAndSweepPwrsnapImportsOnBoot()
        .then((recoveredIds) => {
          if (recoveredIds.length > 0) broadcastCapturesChanged(recoveredIds);
        })
        .catch((cause) => {
          log.error("bundle-import recovery failed", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
        });
      processQueuedOpenFiles();
      // A video duplicate interrupted by the last quit or crash left an
      // intent row naming its staging + destination files; remove them.
      // Mutating, so a profiling run on a cloned DB leaves them alone.
      if (!startupProfilingEnabled()) {
        void recoverInterruptedVideoDuplicates().catch((cause: unknown) => {
          log.warn("video duplicate recovery failed", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
        });
      }
    }
    if (!isE2E && role !== "library") {
      // Read the already-hydrated settings snapshot directly: async hotkey
      // wiring may still be pending (or skipped for profiling). Kicks off
      // an initial check after the main window has mounted so the
      // renderer's banner subscription is alive to receive events.
      // No-op in development (skips gracefully).
      initAppUpdater(() => {
        const settings = getDesktopSettingsStore().getCurrentSnapshot();
        if (!settings) throw new Error("Update settings have not been loaded");
        return settings.updates;
      });
    }
    if (role !== "library") {
      await wireLocalAgentMcpLifecycle();
      scheduleAssetFilenameMaintenance();
    }
    markStartup("main: whenReady bootstrap complete");

    // ── Dev probe-only CLI mode ───────────────────────────────────
    // Detect `--probe=<profile>` AFTER the full boot — unlike --seed,
    // probes need the live UI session (Library window, IPC dispatcher,
    // library handlers). Used to re-measure UI perf against an
    // already-seeded data root without paying the seed cost again.
    if (import.meta.env.DEV && process.env.NODE_ENV !== "production") {
      const probeFlag = process.argv.find((arg) => arg.startsWith("--probe="));
      if (probeFlag !== undefined) {
        const seederModule = await import("./dev/seeder");
        const name = probeFlag.slice("--probe=".length) as Parameters<
          typeof seederModule.runProbeOnly
        >[0];
        // Give the renderer a moment to mount + commit its first row
        // before we kick off the probes — the cold-load probe times
        // window-reload → firstPaint, which depends on the renderer
        // being subscribed.
        setTimeout(() => {
          seederModule
            .runProbeOnly(name)
            .then((result) => {
              log.info("probe CLI run complete", result);
              app.exit(0);
            })
            .catch((cause: unknown) => {
              log.error("probe CLI run failed", {
                message: cause instanceof Error ? cause.message : String(cause)
              });
              app.exit(1);
            });
        }, 1500);
      }
    }

    if (isE2E) {
      let testMcpServer: LocalAgentMcpServer | null = null;
      let testMcpDirectory: string | null = null;
      let testMcpEndpoint: string | null = null;
      // E2E test bridge. Playwright's `electronApp.evaluate(fn, arg)`
      // runs `fn` in the main process; specs reach into the bus via
      // `globalThis.__PWRSNAP_TEST__.dispatch(name, req)` so a single
      // helper covers every command without per-command plumbing.
      // Bridge dependencies are statically imported at the top of the
      // file — earlier versions used `await import(...)` here for
      // perceived production-bundle hygiene, but every one of those
      // modules is already statically imported elsewhere in the main
      // bundle (tray/float-over/db/captures-repo/electron), so the
      // dynamic imports created zero chunking benefit and tripped
      // Vite's "dynamically imported but also statically imported"
      // warnings on every dev/build run.
      const testBridge = {
        // The stdio host must approve the real native consent window.
        startLocalAgentMcp: async () => {
          if (testMcpServer === null) {
            testMcpDirectory = await mkdtemp(join(app.getPath("temp"), "psm-"));
            testMcpEndpoint = process.platform === "win32"
              ? `\\\\.\\pipe\\pwrsnap-e2e-${testMcpDirectory.split(/[\\/]/).pop()}`
              : join(testMcpDirectory, "m.sock");
            testMcpServer = createLocalAgentMcpServer(testMcpEndpoint);
          }
          await testMcpServer.start();
          return { endpoint: testMcpEndpoint!, executable: mcpExecutablePath() };
        },
        stopLocalAgentMcp: async () => {
          await testMcpServer?.stop();
          testMcpServer = null;
          if (testMcpDirectory !== null) await rm(testMcpDirectory, { recursive: true, force: true });
          testMcpDirectory = null;
          testMcpEndpoint = null;
        },
        dispatch: <Name extends string>(name: Name, req: unknown) =>
          bus.dispatch(name as never, req as never, { principal: "ipc" }),
        setRecordingState,
        // UI-only grant metadata seed. Linux/xvfb has no system keychain, so
        // the production grant service correctly refuses to issue encrypted
        // tokens there. Keep this inside the E2E-only bridge and write the
        // isolated test settings service directly; no production command can
        // use this path and the test never receives a usable credential.
        seedLocalAgentGrantMetadata: async (
          grants: Settings["localAgents"]["grants"]
        ) => {
          const { service } = getDesktopSettingsServices();
          const settings = await service.read();
          return service.write({
            localAgents: { grants: [...settings.localAgents.grants, ...grants] }
          });
        },
        // Test-only helpers for seeding rows + reading internal state
        // that isn't bus-exposed. Every helper goes through the same
        // bridge surface so specs don't reach into module internals
        // via dynamic imports — those tend to drift across path /
        // bundler changes.
        // Seed capture rows. An image row gets a real v2 `.pwrsnap`
        // (the coordinator renders nothing else), its layer tree and its
        // source.png cache before the row lands, so Library thumbnails
        // load; a video row is inserted as given. Async — specs must
        // await it before broadcasting captures-changed. `src_path` is
        // accepted as the pre-0005 name of `legacy_src_path`. See
        // persistence/e2e-capture-seed.ts.
        seedCapture: async (input: E2ESeedCaptureInput) => {
          const [result] = await seedCapturesForE2E([input]);
          return result;
        },
        // Batch variant: one SQLite transaction for every row, and the
        // per-fixture decode/thumbnail work is shared, so specs can seed
        // 100+ captures inside a single `electronApp.evaluate`.
        seedCaptures: (inputs: E2ESeedCaptureInput[]) => seedCapturesForE2E(inputs),
        // Insert the video_captures metadata row for a previously-
        // seeded `kind="video"` capture. Specs use this to drive the
        // float-over's video asset branch without spawning a real
        // recording (which would need TCC permission + a Mac).
        seedVideoMetadata: (input: Parameters<typeof insertVideoMetadata>[0]) =>
          insertVideoMetadata(input),
        // Index a camera track for a seeded video. The caller writes the
        // `<id>.camera/` directory (track.json + source) beside the
        // screen file first, exactly where a recording would leave it.
        seedVideoCamera: (captureId: string, camera: Parameters<typeof setVideoCamera>[1]) =>
          setVideoCamera(captureId, camera),
        // Seed a real bundle-backed capture by running the production
        // persistCaptureFromTempV2 pipeline — packs `.pwrsnap`, writes
        // the per-capture source.png cache under <userData>/render-cache/<id>/.
        // Specs that need to exercise bundle-vs-legacy code paths
        // (clear-render-cache recovery, etc.) seed through here instead
        // of the row-only `seedCapture` helper.
        persistBundleCapture: (input: Parameters<typeof persistCaptureFromTempV2>[0]) =>
          persistCaptureFromTempV2(input),
        // Resolve a capture's expected on-disk source.png cache path.
        // Specs use this to assert the file was created at capture
        // time, wiped by Clear, and re-materialized on the next read.
        getCacheSourcePathFor: (captureId: string) => getCacheSourcePath(captureId),
        // Drive the float-over state machine directly. Used by
        // float-over-visibility.spec.ts to assert the toast actually
        // reaches isVisible:true and stays there past the auto-dismiss
        // window — the main bug class the prior e2e suite missed.
        setFloatOverState: (event: Parameters<typeof setFloatOverState>[0]) =>
          setFloatOverState(event),
        getFloatOverWindowId: () => getFloatOverWindowIdForE2E(),
        getEditsVersion: (captureId: string) => {
          const row = getDb()
            .prepare("SELECT edits_version FROM captures WHERE id = ?")
            .get(captureId) as { edits_version: number } | undefined;
          return row?.edits_version ?? null;
        },
        // Read the system clipboard's current image. Returns null
        // when the clipboard doesn't currently hold an image. Used by
        // clipboard-copy.spec.ts to verify each preset (low/med/high)
        // produces an image of the expected width on the clipboard.
        // On macOS that is the pasteboard PNG, which Electron 44 cannot see
        // beside the file URL every PwrSnap copy writes
        // (clipboard/macos-pasteboard-png.ts).
        readClipboardImage: async () => {
          const img =
            process.platform === "darwin"
              ? nativeImage.createFromBuffer((await readMacPasteboardPng()) ?? Buffer.alloc(0))
              : await (await readClipboard()).readImage();
          if (img.isEmpty()) return null;
          const size = img.getSize();
          return { width: size.width, height: size.height, isEmpty: false };
        },
        // `{ title: "", url: "" }` when there is no bookmark — the pre-44
        // `readBookmark()` shape the specs assert against.
        readClipboardBookmark: async () =>
          (await (await readClipboard()).readBookmark()) ?? { title: "", url: "" },
        readClipboardText: async () => (await readClipboard()).readText(),
        readClipboardFormats: async () => [...(await readClipboard()).formats],
        readClipboardBufferText: async (format: string) =>
          (await (await readClipboard()).readBuffer(format)).toString("utf8"),
        // Clear clipboard before the spec runs so we know any image
        // we read back came from THIS test's dispatch, not a stale
        // earlier paste.
        clearClipboard: () => {
          clearClipboard();
        },
        // Tray-sizing test surface. `installTray()` is skipped in E2E
        // mode (no NSStatusItem in tests), so these helpers stand in
        // for the user clicking the tray icon. They drive the same
        // BrowserWindow + resize-channel plumbing the production
        // path uses; only the icon is bypassed.
        showTrayPopover: () => showTrayPopoverForE2E(),
        hideTrayPopover: () => hideTrayPopoverForE2E(),
        // Performance baseline + regression surface. Returns checkpoint
        // deltas (ms relative to call) for the user-visible first-paint
        // path: window construction, dom-ready, did-finish-load,
        // ready-to-show, isVisible, first/stable renderer-resize IPC.
        // Auto-detects mode from the live tray-window state — "cold"
        // when no tray window exists, "prewarmed" when one is already
        // hidden + sized from boot. Spec consumer: tray-first-paint.spec.ts.
        measureTrayFirstPaint: (
          opts?: Parameters<typeof measureTrayFirstPaintForE2E>[0]
        ) => measureTrayFirstPaintForE2E(opts ?? {}),
        // E2E only: opt in to the prewarm-at-boot optimization. In
        // production this is done unconditionally from installTray()
        // — but E2E skips installTray(), so the bridge has to drive it.
        // Spec calls this before measure() to test the optimized path,
        // skips it to test the cold path.
        prewarmTrayPopover: () => {
          prewarmTrayWindow();
        },
        // Drive the open-file pipeline directly from a spec. Same
        // entry point used by `app.on('open-file')` (macOS GUI
        // double-click), `process.argv` cold-start sweeps (terminal
        // `open foo.pwrsnap`), and `second-instance` argv routing.
        // Specs use this to verify the read-manifest → look-up-row
        // → open-in-Library chain without needing to dispatch
        // real macOS NSAppleEvents from Playwright.
        triggerOpenFile: (path: string) => {
          handleSecondInstanceArgv([path]);
        },
        triggerOpenFileHandoff: (path: string) => {
          handleSecondInstanceArgv([], {
            pwrsnapOpenFilePaths: [path]
          });
        },
        // Dock-icon test surface (dock-lifecycle.spec.ts). The
        // capture flow's `activateApp(previousAppPid)` deactivates
        // PwrSnap and, with our floating panels in the window list,
        // AppKit demotes our activation policy to Accessory —
        // stripping the Dock icon and orphaning the Library. These
        // helpers let the spec simulate the strip + reclaim cycle
        // without needing the real screencapture pipeline (which
        // requires TCC permission Playwright doesn't have).
        //
        // `forceReclaimDockIcon` runs the same code production calls
        // after every activateApp — `reclaimDockIconIfLibraryAlive`
        // — with the E2E early-out bypassed. Used to assert the
        // recovery actually re-shows the Dock when the activation
        // policy has drifted to Accessory.
        dockIsVisible: () => app.dock?.isVisible() ?? false,
        // `app.dock.show()` returns a Promise that resolves when
        // AppKit has finished the policy write. Awaiting it inside
        // the bridge means the test's `await dockShow(app)` doesn't
        // race the Cocoa run loop.
        dockShow: async () => {
          if (process.platform !== "darwin") return;
          await app.dock?.show();
        },
        // `app.dock.hide()` is synchronous (calls setActivationPolicy
        // directly), but the visibility flip is observed on the next
        // run-loop tick. The spec's `expectDockVisible` polls, so we
        // don't need an explicit wait here.
        dockHide: () => {
          if (process.platform !== "darwin") return;
          app.dock?.hide();
        },
        forceReclaimDockIcon: () => reclaimDockIconIfLibraryAlive({ force: true }),
        // Library lifecycle helpers for the dock-lifecycle spec.
        // `getLibraryState` returns presence + visibility so the spec
        // can confirm "Library still exists" after a strip — the bug
        // is that the Library exists but is unreachable, not that
        // it's closed. `ensureLibrary` opens it idempotently for
        // tests that need a Library present.
        getLibraryState: (): {
          exists: boolean;
          visible: boolean;
          focused: boolean;
        } => {
          const win = findMainLibraryWindow();
          if (win === null) return { exists: false, visible: false, focused: false };
          return {
            exists: true,
            visible: win.isVisible(),
            focused: win.isFocused()
          };
        },
        ensureLibrary: () => {
          createMainWindow();
        }
      };
      (globalThis as unknown as { __PWRSNAP_TEST__: typeof testBridge }).__PWRSNAP_TEST__ =
        testBridge;
      log.info("e2e bridge installed");
    }
    // Same containment rule as scheduleAssetFilenameMaintenance: no
    // file-deleting GC from profiling runs against a cloned userData.
    // The supervised library child doesn't GC either — the agent owns
    // capture lifecycle.
    if (startupProfilingEnabled()) {
      markStartup("main: boot GC SKIPPED (profiling run)");
    } else if (role !== "library") {
      void runBootGc();
    }

    app.on("activate", () => {
      // Fired when the user clicks the dock icon. Since the dock
      // icon only exists while the library is open, this normally
      // means "raise the library" — but also covers the case where
      // some macOS automation pokes us awake.
      //
      // The earlier `getAllWindows().length === 0` guard was dead
      // code: the focus-sink + tray + float-over panels persist for
      // the app's lifetime, so the array was never empty.
      //
      // Agent role: no Dock icon, no library window to raise — and we
      // must never create one in this process.
      if (role === "agent") return;
      // Bring back the window the user was last in (Settings, Sizzle,
      // Logs, a document window), not always the Library: macOS has
      // already restored the key window by now, and forcing the Library
      // to the front overrode it. Library is the fallback.
      raiseWindowForAppActivate();
    });

    // Defense-in-depth Dock-icon recovery. The capture flow re-claims
    // the Dock icon right after every `activateApp(...)` call (see
    // capture-handlers.ts), but anything else that deactivates PwrSnap
    // while our floating-level panels are in the window list — a
    // future feature that activates another app, a macOS Mission
    // Control transition, a Stage Manager re-tile — can trip the same
    // AppKit demotion path and strip the Dock icon. Whenever PwrSnap
    // becomes inactive, if the Library still exists we re-assert
    // Regular activation policy on the next tick (we let the
    // deactivation settle first; calling app.dock.show() inside the
    // event handler can race with AppKit's policy write).
    //
    // A single setImmediate reclaim isn't enough: AppKit's policy write
    // for the demotion can land AFTER the immediate tick, so the
    // one-shot reclaim sees a still-visible Dock, no-ops, and the
    // demotion then strips the icon with nothing left to catch it.
    // scheduleDockReclaim re-asserts across a spread of delays; each
    // attempt is guarded by `findMainLibraryWindow() !== null` and
    // `app.dock.isVisible() === false`, so steady-state inactive apps
    // with no Library aren't churned and recovered ones stop after the
    // first hit.
    //
    // Combined (single-process) role only: in the split the agent never
    // owns a Library window or Dock icon, and the library process never
    // loses its Dock icon to this AppKit demotion (no floating panels
    // there) — so the recovery is only relevant when capture + Library
    // share one process.
    if (process.platform === "darwin" && !isE2E && role === "combined") {
      app.on("did-resign-active", () => {
        scheduleDockReclaim();
      });
    }
  });

  app.on("window-all-closed", () => {
    // The tray icon keeps the app alive after the main window closes —
    // matches the expected menubar-app lifecycle on every platform.
    //
    // The library role also stays alive: closing the last window
    // behaves like any macOS document app — the process and its Dock
    // icon remain, and Dock-click / tray "Open Library" / float-over
    // "Edit" re-show a window instantly without a process relaunch.
    // ⌘Q (or right-click Dock → Quit) quits it for real; the agent's
    // ensure-on-demand supervision respawns it on the next intent.
    //
    // EXCEPT when the agent pipe is dead (agent crashed / force-
    // killed): a resident library with no bridge is a zombie — a fresh
    // user launch starts a NEW agent with its own child. Quit instead.
    if (role === "library" && !isAgentBridgeConnected()) {
      log.info("last window closed with agent bridge down — quitting orphaned library");
      app.quit();
    }
  });

  // Track whether we've already initiated the recording-cancel
  // teardown, and keep every later quit pass behind its pending work.
  let recordingQuitBarrier: "idle" | "waiting" | "complete" = "idle";
  /**
   * How long ⌘Q waits for a stopping/processing take to finalize before
   * quitting regardless. Generous enough for an ordinary encode + move,
   * short enough that a wedged persistence cannot make the app unquittable.
   */
  const RECORDING_QUIT_BARRIER_TIMEOUT_MS = 15_000;
  app.on("will-quit", (event) => {
    if (recordingQuitBarrier === "waiting") {
      event.preventDefault();
      return;
    }
    // If the user quits with a recording attempt alive, let the recording
    // service own the transition before ordinary teardown. Lead-in and active
    // capture are cancelled cleanly. Once Stop has begun, wait for the
    // authoritative ready/failed transition so quitting cannot discard a clip
    // while recorder exit or persistence is still in flight.
    if (isRecordingActive() && recordingQuitBarrier === "idle") {
      recordingQuitBarrier = "waiting";
      event.preventDefault();
      const phase = getRecordingState().phase;
      const finish =
        phase === "stopping" || phase === "processing"
          ? new Promise<void>((resolve) => {
              let settled = false;
              let unsubscribe = (): void => undefined;
              let deadline: ReturnType<typeof setTimeout> | undefined;
              const settle = (): void => {
                settled = true;
                clearTimeout(deadline);
                unsubscribe();
                resolve();
              };
              const onState = (state: ReturnType<typeof getRecordingState>): void => {
                if (state.phase !== "ready" && state.phase !== "failed" && state.phase !== "idle") {
                  return;
                }
                settle();
              };
              // Bounded. `preventDefault()` has already run and
              // the barrier is waiting, so if this promise never
              // settles the app can no longer be quit at all — and the two
              // phases it waits on are exactly the ones `recording:cancel`
              // refuses, so nothing can break the wait from outside.
              // Persistence moves the clip into `~/Documents/PwrSnap`, which
              // is TCC-gated and parks without bound while the consent
              // prompt is pending (AGENTS.md, "Never block the main thread on
              // a TCC-gated path"), so the hang is reachable, not theoretical.
              // Giving up loses at most the finalization of one clip; not
              // giving up loses the ability to quit.
              // Finalization runs during diagnostics flushing too. Share the
              // original quit budget rather than adding another 15 seconds.
              const remainingMs = diagnosticsShutdown.remainingQuitTime(
                RECORDING_QUIT_BARRIER_TIMEOUT_MS
              );
              deadline = setTimeout(() => {
                if (settled) return;
                getMainLogger("pwrsnap:bootstrap").warn(
                  "recording quit barrier timed out; quitting anyway",
                  { phase, waitedMs: RECORDING_QUIT_BARRIER_TIMEOUT_MS }
                );
                settle();
              }, remainingMs);
              unsubscribe = subscribeToRecordingState(onState);
              // subscribeToRecordingState emits synchronously. If finalization
              // won the race before registration returned, remove the newly
              // installed listener after its handle becomes available.
              if (settled) unsubscribe();
            })
          : getRecordingService().cancel();
      void finish
        .catch((cause) => {
          getMainLogger("pwrsnap:bootstrap").warn("recording quit barrier failed", {
            message: cause instanceof Error ? cause.message : String(cause)
          });
        })
        .finally(() => {
          // Only settlement (including the deadline) releases teardown.
          // Repeated quit requests cannot overtake cancellation/finalization.
          recordingQuitBarrier = "complete";
          // Retry from a macrotask: will-quit is
          // emitted from a native task, so a retry that settles in
          // microtasks runs inside it and is lost (quit-retry.ts).
          retryQuitAfterDispatch(() => app.quit());
        });
      return;
    }
    hotkeyRegistrationManager.dispose();
    globalShortcut.unregisterAll();
    // Take the supervised library child down with the agent. No-op in
    // combined/library roles (nothing was ever spawned).
    stopLibraryProcess();
    disposeCodexProfileHandlers();
    disposeTransientWindows();
    disposeIpcDispatcher();
    // Close the ACP chat MCP tool-RPC server + remove its socket file. No-op
    // when the bridge never started (no ACP chat used this run).
    void getToolRpcServer()
      .stop()
      .catch(() => undefined);
    // Close every pooled ACP agent process (warmed at startup / acquired by a
    // chat surface). No-op when no agent was ever pooled.
    void closeAcpAgentPool().catch(() => undefined);
    // Close the shared Codex App Server process owner. No-op when Codex was
    // never used this run.
    void closeCodexAgentPool().catch(() => undefined);
    disposeLocalAgentMcpSettingsListener?.();
    disposeLocalAgentMcpSettingsListener = null;
    if (localAgentMcpLifecycle !== null) {
      void localAgentMcpLifecycle.setEnabled(false);
      localAgentMcpLifecycle = null;
    }
    localAgentConsentBroker?.denyAll();
    localAgentConsentBroker = null;
    // Tear down the shared composite-thumbnail worker eagerly so an
    // in-flight encode (e.g. a deferred v1→v2 sweep still running) is
    // rejected and the worker terminated on our terms, rather than the
    // thread being reaped mid-event when the process exits.
    shutdownCompositeThumbnailWorker();
    // Cancel pending debounced re-packs BEFORE the DB closes — a
    // repack timer firing post-close throws uncaught from
    // getCaptureById. Next boot's edits_version check re-packs
    // whatever this drops.
    cancelScheduledRepacks();
    closeDatabase();
  });
}

bootstrapApp();
