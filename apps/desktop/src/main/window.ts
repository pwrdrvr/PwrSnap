import {
  app,
  BrowserWindow,
  contentTracing,
  screen,
  type BrowserWindowConstructorOptions,
  type Rectangle
} from "electron";
import { basename, join } from "node:path";
import {
  APP_DOCUMENT_KINDS,
  APP_DOCUMENT_TITLES,
  EVENT_CHANNELS,
  FLOAT_OVER_WIDTH_REGULAR_DIP,
  TRAY_WIDTH_REGULAR_DIP,
  type AppDocumentKind,
  type HotCpuProfileTarget,
  type Settings
} from "@pwrsnap/shared";
import { AppWindowFocusOrder, type ActivateWindowState } from "./app-window-focus-order";
import { bus } from "./command-bus";
import { isFocusSinkWindow } from "./focus-sink";
import { installDevelopmentDockIcon, showDockWithDevelopmentIcon } from "./development-dock-icon";
import { ChromiumTrace } from "./diagnostics/chromium-trace";
import { createHotCpuProfileSession, type HotCpuProfileSession } from "./diagnostics/hot-cpu-profile-session";
import { hotCpuDiagnosticsRoot } from "./diagnostics/hot-cpu-profile-paths";
import { hotCpuChromiumTraceEnabled, resolveHotCpuProfileConfig } from "./diagnostics/hot-cpu-profile-config";
import { HotCpuProfiler, type HotCpuTarget } from "./diagnostics/hot-cpu-profiler";
import { createMainProcessHotCpuTarget } from "./diagnostics/main-process-hot-cpu-target";
import { broadcastRendererEventToLocalWindows } from "./events";
import { relayRendererEventToPeer } from "./process-split/event-relay";
import {
  getStartupAppearanceArgs,
  getStartupBackgroundColor,
  STARTUP_BG_DARK
} from "./settings/startup-appearance";
import { linuxSquareCorners } from "./linux-window-corners";
import { getMainLogFilePath, getMainLogger } from "./log";
import { attachRendererStartupProfiling, isMainProcessStartupProfileActive } from "./startup-profiler";
import { getRuntimeProcessRole } from "./process-role";
import { activateForUserSurface } from "./process-split/activate-user-surface";
import { signalLibraryWindowReady } from "./process-split/agent-bridge";
import { showWindowWhenReady } from "./window-show";
import { getDesktopSettingsStore } from "./settings/desktop-settings-store";
import { wireSizzleCloseBarrier } from "./sizzle/sizzle-close-barrier";
import {
  allowNextHotkeyRecorderDocument,
  currentHotkeyRecorderDocument,
  fenceHotkeyRecorderDocument
} from "./hotkeys/hotkey-recorder-document";
import {
  defaultLibraryWindowBounds,
  fitLibraryWindowBoundsToWorkArea,
  LIBRARY_WINDOW_MIN_HEIGHT,
  LIBRARY_WINDOW_MIN_WIDTH,
  readLibraryWindowBounds,
  writeLibraryWindowBounds
} from "./library-window-state";

const log = getMainLogger("pwrsnap:window");
const hotCpuLog = getMainLogger("pwrsnap:hot-cpu");
const hotCpuProfilerSyncHandlers = new Map<number, (reason: string) => void>();
const hotCpuProfilerSlots = new Set<HotCpuProfilerSlot>();
let hotCpuShuttingDown = false;
const chromiumTrace = new ChromiumTrace(() => contentTracing, (message) => hotCpuLog.warn(message), {
  workerModule: join(import.meta.dirname, "chromium-trace-worker.js")
});
let chromiumTraceAllowed = false;
const traceEligibleProfilers = new Set<HotCpuProfiler>();
const tracePublications = new Set<Promise<void>>();

function updateChromiumTrace(): Promise<void> {
  return chromiumTrace.setArmed(!hotCpuShuttingDown && chromiumTraceAllowed && traceEligibleProfilers.size > 0);
}

function captureChromiumTrace(
  session: HotCpuProfileSession, profilePath: string, triggerMonotonicMs: number,
  capturedAt: string, profileDurationMs: number
): (written: boolean) => void {
  const filename = basename(profilePath, ".cpuprofile") + ".trace.json";
  let settle!: (written: boolean) => void;
  const profile = new Promise<boolean>((resolve) => { settle = resolve; });
  const publication = chromiumTrace.capture(join(session.directoryPath, filename),
    triggerMonotonicMs, profile, profileDurationMs
  ).then(async (result) => {
    if (result.status === "skipped" && result.reason === "canceled") return;
    if (result.status === "written") await session.registerArtifact(filename);
    await session.appendEvent({
      capturedAt: new Date().toISOString(),
      type: `chromium-trace-${result.status}`,
      detail: { filename, triggerAt: capturedAt, ...result }
    });
  }).catch(() => hotCpuLog.warn("Could not register Chromium trace in the hot CPU session"));
  tracePublications.add(publication);
  void publication.then(() => tracePublications.delete(publication));
  return settle;
}

/**
 * Per-platform window chrome for the main + secondary app windows.
 *
 * - **macOS**: `hiddenInset` title bar + inset traffic lights. The menu is the
 *   global macOS app menu bar (always present), so nothing to do per-window.
 * - **Windows**: reclaim the native title bar via `titleBarStyle: "hidden"` and
 *   draw the native min/max/close as a themed overlay in the top-right of our
 *   41px top bar (`titleBarOverlay`). Secondary windows (Settings/Sizzle/doc)
 *   hide the native menu bar (`autoHideMenuBar`) — they don't need
 *   File/Edit/View; the main Library window keeps it visible for
 *   discoverability (Alt still toggles it).
 * - **Linux**: frameless, and the renderer paints the whole strip — the same
 *   menu bar Windows draws, plus the caption buttons (`WindowControls.tsx`,
 *   backed by `window-controls-bridge.ts`) that neither the traffic lights nor
 *   `titleBarOverlay` exist to provide there. `titleBarStyle: "hidden"` IS
 *   `frame: false` on Linux (`has_frame_` is false for any style but
 *   `kNormal`), and a frameless window never builds a native menu bar —
 *   `RootView::SetMenu` returns early on `!has_frame()`, *after* registering
 *   that menu's accelerators, so ⌘-equivalents keep working with no bar to
 *   hang them on. Nothing needs `autoHideMenuBar`.
 *
 *   This brings PwrSnap in line with PwrAgent and PwrGit, which already ship
 *   this chrome on Linux. The window keeps its resize borders — frameless
 *   windows are still resizable via `FramelessView::ResizingBorderHitTest`
 *   (inside-bounds border, 16px corner grabs) — but Electron gives it an
 *   `OpaqueFrameView`: no border, no rounded corners, and no X11 drop shadow.
 *   That is what the `#root::after` hairline in library.css stands in for.
 *   The corners stay square: Electron 43+ rounds a frameless Linux window by
 *   default, and every window here opts out through `linuxSquareCorners()`
 *   (see linux-window-corners.ts for why).
 *
 *   Until 2026-09 this branch did not exist: every non-win32 platform was
 *   handed `titleBarStyle: "hiddenInset"`, and Linux kept an ordinary frame
 *   only because Electron's option converter accepts that value under
 *   `#if BUILDFLAG(IS_MAC)` (shell/browser/native_window.cc) — off macOS the
 *   string fails to convert and the option is dropped. The result was a title
 *   bar, a native menu bar, and our own top bar stacked three deep, with the
 *   product name written twice.
 */
type MenuVisibility = "visible" | "hidden";

/**
 * macOS traffic-light (stoplight) inset for every window that spreads
 * `platformWindowChrome()`. Both numbers are DERIVED from the chrome bar those
 * windows share, not eyeballed. Re-derive them here if that bar changes; don't
 * nudge them to taste.
 *
 * These are Pwr-family values: PwrGit and PwrAgent put their stoplights at
 * the same point in the same 40px strip, and the strip spec lives in PwrGit's
 * `renderer/src/features/chrome/AGENTS.md` (pwrdrvr/PwrGit#361). Change them
 * in all three apps together, never in one.
 *
 * A macOS button is a 14pt frame on a 23pt pitch (measured on macOS 26), so
 * the group is 60pt wide and ends at `x + 60`. Electron's `y` is the top of
 * the button.
 *
 * **x = 16** is the chrome bar's own content inset — `.psl__topbar`,
 * `.pss__titlebar`, and `.szl__titlebar` all use `padding: 0 16px`
 * (`.ps-doc__titlebar` uses 20px). The buttons are the leftmost thing in that
 * bar, so they start on the same rail everything else lines up on. The group
 * then ends at x=76, 20px short of the brand, which every bar starts at x=96
 * on macOS (`--mac-traffic-light-reserve`).
 *
 * **y = 13** centres the 14pt button in the 40pt FILL: (40 - 14) / 2 = 13, so
 * its centre is y=20 — the line the mark, the wordmark's capitals and the
 * toolbar controls centre on too. Every bar declares
 * `grid-template-rows: 41px ...` (`.psl`, `.pss`, `.szl`, `.ps-doc`) with
 * `box-sizing: border-box` and a 1px `border-bottom`, so the divider sits
 * BELOW the 40pt fill rather than inside it. The fill has to be an even
 * height for this to work: Electron takes whole points, and a 14pt button
 * centres on a whole point only. `titleBarOverlayForTheme()` pins the Windows
 * caption strip to the same 40pt fill — keep the two in step.
 *
 * Five of the six consumers render one of those bars: Library (`.psl`),
 * Settings (`.pss`), Sizzle (`.szl`), the document windows and the logs
 * window (both `.ps-doc`). **The local-agent consent window is the exception**
 * — it has no chrome bar, only a plain opaque 52px strip (the column's top
 * padding, and the drag region) that scrolled content passes under, so the
 * buttons float over plain background there and the derivation above does not
 * describe it. That is tolerated, not overlooked: if that window ever grows a
 * real title bar, the inset needs re-deriving against it.
 *
 * History: `x` was 20 from the 2026-05 build-out and never re-derived, which
 * left the buttons 4pt past the rail. `y` was 18 in the old 52px bar, whose
 * divider sat INSIDE the row: that left a 51pt fill with no whole-point
 * centre, so the buttons sat half a point high in Settings, Sizzle and the
 * document windows — and 1.5pt high in the Library, whose `.psl` also carried
 * a 1px outer border that pushed its bar down to y=1. Pinned by
 * `macos-traffic-light-position.test.ts`, which also fails if a seventh
 * window starts consuming this without being classified.
 *
 * Frozen because it is exported — `as const` is compile-time only, so without
 * this one stray write from any importer would move the buttons on every
 * window opened afterwards. Callers spread it rather than passing it on.
 */
export const MACOS_TRAFFIC_LIGHT_POSITION = Object.freeze({ x: 16, y: 13 });

function platformWindowChrome(menu: MenuVisibility): BrowserWindowConstructorOptions {
  if (process.platform === "win32") {
    return {
      titleBarStyle: "hidden",
      titleBarOverlay: titleBarOverlayForTheme(),
      autoHideMenuBar: menu === "hidden"
    };
  }
  if (process.platform === "darwin") {
    // Hidden-inset title bar + inset traffic lights. The renderer clears room
    // for them with `--mac-traffic-light-reserve`, scoped to
    // `:root[data-platform="darwin"]` — the two halves are pinned against each
    // other by macos-traffic-light-position.test.ts.
    // Spread, don't share: the frozen constant guards against an importer
    // mutating our source of truth, while the copy keeps one window's options
    // object from being reachable by any other.
    return {
      titleBarStyle: "hiddenInset",
      trafficLightPosition: { ...MACOS_TRAFFIC_LIGHT_POSITION }
    };
  }
  // Linux: plain frameless. There is no overlay API to hand the caption
  // buttons to and no traffic lights to inset, so the renderer paints both the
  // buttons and the menu bar into the strip — see the header comment. `menu`
  // is deliberately not consulted here: a frameless window builds no native
  // menu bar, so there is nothing for `autoHideMenuBar` to act on.
  return { titleBarStyle: "hidden" };
}

// Title-bar (caption-button strip) background. This MUST match the renderer's
// title bar — which paints `var(--bg-sidebar)`, NOT the page background — so the
// native min/max/close buttons blend seamlessly into our chrome instead of
// sitting on a slightly-off rectangle (most visible in light theme: pure white
// behind cream). GitHub Desktop does the same: set the overlay to the title-bar
// color. Keep these in sync with `--bg-sidebar` in tokens.css.
const TITLEBAR_BG_DARK = "#050505";
const TITLEBAR_BG_LIGHT = "#f7f4ef";

/** Themed Windows title-bar overlay (the native caption-button strip). Color
 *  matches the title bar's `--bg-sidebar` so the strip reads as part of our
 *  chrome rather than a system band.
 *
 *  Height is 40 — the renderer's title-bar FILL, one less than its 41px row —
 *  on purpose: the bar's 1px bottom border (`border-bottom: var(--border-subtle)`)
 *  sits below the fill, so the overlay leaves it uncovered and the divider line
 *  continues UNDER the native min/max/close buttons on every window (GitHub
 *  Desktop does this). At full height the overlay would cover the border. It
 *  is the same 40pt band the macOS stoplights centre in — see
 *  MACOS_TRAFFIC_LIGHT_POSITION. */
function titleBarOverlayForTheme(): { color: string; symbolColor: string; height: number } {
  const isDark = getStartupBackgroundColor() === STARTUP_BG_DARK;
  return {
    color: isDark ? TITLEBAR_BG_DARK : TITLEBAR_BG_LIGHT,
    symbolColor: isDark ? "#cdcdcd" : "#333333",
    height: 40
  };
}

/**
 * Re-apply the themed title-bar overlay to every Windows window that has one.
 * Call when the theme changes (settings write or OS appearance flip) so the
 * caption strip doesn't keep its construction-time colors. No-op off win32;
 * frameless windows without an overlay (tray, float-over, selector) throw on
 * `setTitleBarOverlay` and are skipped.
 */
export function refreshWindowsTitleBarOverlay(): void {
  if (process.platform !== "win32") return;
  const overlay = titleBarOverlayForTheme();
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.setTitleBarOverlay(overlay);
    } catch {
      // Window has no overlay (frameless tray/float-over/selector) — skip.
    }
  }
}
const SETTINGS_WINDOW_WIDTH = 1440;
const SETTINGS_WINDOW_HEIGHT = 860;
const LOCAL_AGENT_CONSENT_WINDOW_WIDTH = 680;
const LOCAL_AGENT_CONSENT_WINDOW_HEIGHT = 760;
const SIZZLE_WINDOW_WIDTH = 1280;
const SIZZLE_WINDOW_HEIGHT = 820;
const APP_DOCUMENT_WINDOW_WIDTH = 920;
const APP_DOCUMENT_WINDOW_HEIGHT = 760;
const LOGS_WINDOW_WIDTH = 1040;
const LOGS_WINDOW_HEIGHT = 760;
const BURST_REVIEW_WINDOW_WIDTH = 1280;
const BURST_REVIEW_WINDOW_HEIGHT = 820;
const LIBRARY_WINDOW_STATE_FILENAME = "library-window-state.json";
const LIBRARY_WINDOW_STATE_DEBOUNCE_MS = 250;

type PlacementSource = {
  sourceWindowId?: number | undefined;
  sourceBounds?: Rectangle | undefined;
};

/**
 * Module-level reference to the (singleton) Library window.
 *
 * Why a tracked ref instead of `BrowserWindow.getAllWindows().find(...)`:
 *
 *   1. The library's URL is the only one without a `stage=` fragment,
 *      but the focus-sink loads `data:text/html,` which ALSO has no
 *      stage — the URL-regex check would silently match the sink and
 *      "focus" / "raise" the wrong window.
 *   2. The dock-icon lifecycle (show on open, hide on close) needs to
 *      be wired to the SAME object the rest of the app treats as the
 *      library — easier to reason about with a single source of truth.
 *
 * Cleared in the `closed` handler.
 */
let libraryWindow: BrowserWindow | null = null;

/**
 * Module-level reference to the (singleton) Settings window.
 * Cleared in the `closed` handler. Same rationale as `libraryWindow`:
 * a single source of truth makes the "open / focus existing" verb
 * idempotent without scanning every BrowserWindow.
 */
let settingsWindow: BrowserWindow | null = null;
let sizzleWindow: BrowserWindow | null = null;
let logsWindow: BrowserWindow | null = null;
/** One Burst Review window per open burst, keyed by burst id. */
const burstReviewWindows = new Map<string, BrowserWindow>();
const appDocumentWindows = new Map<AppDocumentKind, BrowserWindow>();

type RendererStage =
  | "tray"
  | "float-over"
  | "settings"
  | "logs"
  | "burst-review"
  | "document"
  | "sizzle"
  | "recording-controller"
  | "recording-frame"
  | "permission-guide"
  | "local-agent-consent";
type RendererTarget = { kind: "url"; url: string } | { kind: "file"; path: string; hash?: string };

export function getPreloadPath(): string {
  return join(__dirname, "../preload/index.cjs");
}

function developmentRendererUrl(): string | undefined {
  if (app.isPackaged) return undefined;
  return process.env.ELECTRON_RENDERER_URL;
}

function rendererTarget(stage?: RendererStage, extraHash?: string): RendererTarget {
  const baseHash = stage ? `stage=${stage}` : undefined;
  const hash = baseHash !== undefined && extraHash !== undefined
    ? `${baseHash}&${extraHash}`
    : baseHash ?? extraHash;
  const devUrl = developmentRendererUrl();
  if (devUrl !== undefined) {
    const url = devUrl + (hash ? `#${hash}` : "");
    return { kind: "url", url };
  }
  if (hash !== undefined) {
    return {
      kind: "file",
      path: join(__dirname, "../renderer/index.html"),
      hash
    };
  }
  return {
    kind: "file",
    path: join(__dirname, "../renderer/index.html")
  };
}

function loadRenderer(window: BrowserWindow, target: RendererTarget): void {
  if (target.kind === "url") {
    void window.loadURL(target.url);
  } else {
    void window.loadFile(target.path, target.hash ? { hash: target.hash } : undefined);
  }
}

const baseWebPreferences = {
  preload: getPreloadPath(),
  contextIsolation: true,
  sandbox: true,
  nodeIntegration: false
} as const;

/** Build a per-window `webPreferences` that carries the persisted
 *  theme through `additionalArguments`. The preload reads it from
 *  `process.argv` and surfaces it on `window.__pwrsnapAppearance` so
 *  the inline bootstrap in `index.html` has a synchronous, main-side
 *  source of truth for the first paint — no localStorage race, no
 *  flash-of-wrong-theme on cold launch.
 *
 *  Resolved fresh per-window (rather than memoized) so a theme change
 *  in the Settings page propagates to the next window opened without
 *  any cache-invalidation plumbing. The read is a small synchronous
 *  JSON parse, cheap enough that the simpler model wins. */
function themedWebPreferences(): Electron.WebPreferences {
  return {
    ...baseWebPreferences,
    additionalArguments: [...getStartupAppearanceArgs()],
    // Split mode only: keep the renderer at full priority even when the
    // window is hidden / its process isn't frontmost. Default `true`
    // lets Chromium throttle a backgrounded renderer's main thread +
    // timers (React's concurrent scheduler included). The split spawns
    // the library before it comes frontmost, so its first render can run
    // backgrounded — we don't want it throttled. Combined mode is left
    // at the Electron default (today's behavior) so the experiment-off
    // app is byte-for-byte unchanged.
    ...(getRuntimeProcessRole() !== "combined" ? { backgroundThrottling: false } : {})
  };
}

function isE2E(): boolean {
  return process.env.PWRSNAP_E2E === "1";
}

function libraryWindowStatePath(): string {
  return join(app.getPath("userData"), LIBRARY_WINDOW_STATE_FILENAME);
}

function initialWindowsLibraryBounds(): Rectangle {
  const saved = readLibraryWindowBounds(libraryWindowStatePath());
  if (saved === null) {
    return defaultLibraryWindowBounds(screen.getPrimaryDisplay().workArea);
  }
  const display = screen.getDisplayMatching(saved);
  return fitLibraryWindowBoundsToWorkArea(saved, display.workArea);
}

/**
 * macOS: open the Library on the display the user is working on, centered
 * in its work area. With no position, AppKit picks the main display, which
 * can be another monitor entirely, or one running a full-screen app.
 * Opening there made PwrSnap the active app on that display; its menu bar
 * was hidden by the full-screen app, and the PwrSnap status item went with
 * it until the window was dragged to the display the user was on.
 *
 * E2E keeps its requested size: hosted macOS CI has a 1024x768 display,
 * and its visual goldens are taken at a larger viewport.
 */
function macLibraryWindowBounds(): Rectangle | null {
  if (process.platform !== "darwin" || isE2E()) return null;
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  return defaultLibraryWindowBounds(display.workArea);
}

function wireWindowsLibraryBoundsPersistence(window: BrowserWindow): void {
  let timer: NodeJS.Timeout | null = null;

  const persist = (): void => {
    if (window.isDestroyed()) return;
    try {
      writeLibraryWindowBounds(libraryWindowStatePath(), window.getNormalBounds());
    } catch (error) {
      log.warn("failed to persist Library window bounds", {
        message: serializeError(error)
      });
    }
  };

  const schedule = (): void => {
    if (window.isMinimized() || window.isMaximized() || window.isFullScreen()) return;
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      persist();
    }, LIBRARY_WINDOW_STATE_DEBOUNCE_MS);
  };

  window.on("move", schedule);
  window.on("resize", schedule);
  window.on("close", () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    persist();
  });
}

function serializeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function diagnosticsOutputRoot(): string {
  return hotCpuDiagnosticsRoot();
}

async function readHotCpuSettings(): Promise<Settings> {
  return getDesktopSettingsStore().read();
}

function syncChromiumTracePreference(settings: Settings): void {
  const general = settings.general;
  const preference = hotCpuChromiumTraceEnabled(process.env, general.hotCpuProfilingCaptureChromiumTrace);
  chromiumTraceAllowed = preference && (
    general.hotCpuProfilingEnabled || general.hotCpuProfilingCaptureHeapSnapshot || resolveHotCpuProfileConfig().enabled
  );
  void updateChromiumTrace();
  if (!preference) chromiumTrace.cancelCapture();
}

export function syncHotCpuProfilersFromSettings(reason: string, settings?: Settings): void {
  if (settings) syncChromiumTracePreference(settings);
  for (const sync of hotCpuProfilerSyncHandlers.values()) {
    sync(reason);
  }
}

type EnabledHotCpuConfig = Extract<
  ReturnType<typeof resolveHotCpuProfileConfig>,
  { enabled: true }
>;

type HotCpuProfilerSlot = {
  sync: (reason: string) => void;
  stop: (reason: string) => Promise<void>;
  shutdown: () => Promise<void>;
  /** A profiler is running, starting, or still stopping. */
  isActive: () => boolean;
};

/**
 * True while any monitor has a profiler that a quit flush would have to save.
 * Not "any slot exists": the main-process slot is installed at boot for every
 * role, profiling enabled or not.
 */
export function hasActiveHotCpuProfilers(): boolean {
  return chromiumTrace.hasPendingWork || tracePublications.size > 0 ||
    [...hotCpuProfilerSlots].some((slot) => slot.isActive());
}

/** Stop main and renderer captures before their debugger targets are destroyed. */
export async function stopHotCpuProfilers(): Promise<void> {
  hotCpuShuttingDown = true;
  await Promise.all([
    chromiumTrace.shutdown(8_500),
    ...[...hotCpuProfilerSlots].map((slot) => slot.shutdown())
  ]);
  await Promise.all(tracePublications);
}

function hotCpuConfigKey(hotCpuConfig: EnabledHotCpuConfig): string {
  return JSON.stringify({
    startDelayMs: hotCpuConfig.startDelayMs,
    profileDurationMs: hotCpuConfig.profileDurationMs,
    cooldownMs: hotCpuConfig.cooldownMs,
    maxProfiles: hotCpuConfig.maxProfiles,
    captureHeapSnapshot: hotCpuConfig.captureHeapSnapshot,
    heapSnapshotLimit: hotCpuConfig.heapSnapshotLimit
  });
}

/** Session + profiler construction shared by the renderer and
 *  main-process monitors. Each target gets its own session directory
 *  (same session.json / samples.ndjson / events.ndjson format; the
 *  manifest's `target` field and the `<target>-hot-NNNN.cpuprofile`
 *  artifact names tell them apart). */
async function createHotCpuProfilerForTarget(options: {
  config: EnabledHotCpuConfig;
  target: HotCpuProfileTarget;
  hotCpuTarget: HotCpuTarget;
}): Promise<HotCpuProfiler | null> {
  const created = await createHotCpuProfileSession({
    config: options.config,
    target: options.target,
    versions: {
      appVersion: app.getVersion(),
      electronVersion: process.versions.electron ?? "unknown",
      chromeVersion: process.versions.chrome ?? "unknown",
      nodeVersion: process.versions.node
    }
  });

  if (!created.ok) {
    hotCpuLog.error("failed to initialize hot CPU diagnostics", {
      target: options.target,
      message: created.message
    });
    return null;
  }

  hotCpuLog.info("session directory", {
    target: options.target,
    sessionDirectory: created.session.directoryPath
  });

  const captureTrace = options.target === "renderer";
  const profiler = new HotCpuProfiler({
    config: options.config,
    getAppMetrics: () => app.getAppMetrics(),
    ...(captureTrace ? {
      onEligibilityChanged: () => {
        if (profiler.canCaptureAnotherProfile()) traceEligibleProfilers.add(profiler);
        else traceEligibleProfilers.delete(profiler);
        return updateChromiumTrace();
      },
      onProfileTriggered: (profilePath, triggerMonotonicMs, capturedAt) => chromiumTraceAllowed
        ? captureChromiumTrace(created.session, profilePath, triggerMonotonicMs, capturedAt, options.config.profileDurationMs)
        : undefined
    } : {}),
    onHeapSnapshotLimitReached: async () => {
      await bus.dispatch(
        "settings:write",
        { general: { hotCpuProfilingCaptureHeapSnapshot: false } },
        { principal: "bridge" }
      );
      syncHotCpuProfilersFromSettings("heap-snapshot-limit-reached");
    },
    onProfileWritten: (event) => {
      broadcastRendererEventToLocalWindows(EVENT_CHANNELS.hotCpuProfileCaptured, event);
      relayRendererEventToPeer(EVENT_CHANNELS.hotCpuProfileCaptured, event);
    },
    session: created.session,
    target: options.hotCpuTarget
  });
  return profiler;
}

/** Settings-synced lifecycle for one profiler target: serialized syncs,
 *  config-key change detection, and generation-guarded stop. Both the
 *  per-window renderer monitor and the app-global main-process monitor
 *  run through this so their semantics cannot drift. */
function createHotCpuProfilerSlot(options: {
  target: HotCpuProfileTarget;
  isReady: () => boolean;
  createProfiler: (config: EnabledHotCpuConfig) => Promise<HotCpuProfiler | null>;
}): HotCpuProfilerSlot {
  let configKey: string | null = null;
  let profilerPromise: Promise<HotCpuProfiler | null> | null = null;
  let startedProfiler: HotCpuProfiler | null = null;
  let generation = 0;
  let syncQueue: Promise<void> = Promise.resolve();
  const stopping = new Set<Promise<void>>();

  const stopCurrent = async (reason: string): Promise<void> => {
    generation += 1;
    const pending = profilerPromise;
    configKey = null;
    profilerPromise = null;
    startedProfiler = null;
    if (pending === null) return;

    try {
      const profiler = await pending;
      await profiler?.stop(reason);
    } catch (error) {
      hotCpuLog.warn("failed to stop hot CPU diagnostics", {
        reason,
        target: options.target,
        error: serializeError(error)
      });
    }
  };

  const stop = (reason: string): Promise<void> => {
    const task = stopCurrent(reason);
    stopping.add(task);
    void task.then(() => stopping.delete(task), () => stopping.delete(task));
    return task;
  };

  const run = async (reason: string): Promise<void> => {
    try {
      if (hotCpuShuttingDown || !options.isReady()) return;

      const settings = await readHotCpuSettings();
      if (hotCpuShuttingDown) return;
      syncChromiumTracePreference(settings);
      const captureHeapSnapshot = settings.general.hotCpuProfilingCaptureHeapSnapshot;
      const hotCpuConfig = resolveHotCpuProfileConfig({
        captureHeapSnapshot,
        ...(settings.general.hotCpuProfilingRules ? { captureRules: settings.general.hotCpuProfilingRules } : {}),
        enabled: settings.general.hotCpuProfilingEnabled || captureHeapSnapshot,
        heapSnapshotLimit: settings.general.hotCpuProfilingHeapSnapshotLimit,
        outputRoot: diagnosticsOutputRoot(),
        repoRoot: process.cwd(),
        slowburnThresholdPercent:
          settings.general.hotCpuProfilingSlowburnThresholdPercent,
        startDelayMs: settings.general.hotCpuProfilingStartDelayMs,
        target: options.target,
        triggerMode: settings.general.hotCpuProfilingTriggerMode
      });

      if (!hotCpuConfig.enabled) {
        await stop(reason);
        return;
      }

      const nextConfigKey = hotCpuConfigKey(hotCpuConfig);
      if (profilerPromise !== null) {
        if (configKey === nextConfigKey) {
          startedProfiler?.updateRules(hotCpuConfig);
          return;
        }
        await stop(reason);
      }

      await Promise.all(stopping);
      if (hotCpuShuttingDown || !options.isReady()) return;

      const startGeneration = generation;
      configKey = nextConfigKey;
      profilerPromise = options.createProfiler(hotCpuConfig);
      const profiler = await profilerPromise;
      if (startGeneration !== generation) {
        await profiler?.stop("settings-changed");
        return;
      }

      if (profiler === null) {
        profilerPromise = null;
        configKey = null;
        return;
      }

      await profiler.start();
      if (startGeneration === generation) startedProfiler = profiler;
    } catch (error) {
      hotCpuLog.warn("failed to sync hot CPU diagnostics", {
        reason,
        target: options.target,
        error: serializeError(error)
      });
    }
  };

  const sync = (reason: string): void => {
    syncQueue = syncQueue.then(
      () => run(reason),
      () => run(reason)
    );
    void syncQueue;
  };

  const slot = {
    sync,
    stop,
    shutdown: async (): Promise<void> => {
      await Promise.all([stop("app-quit"), syncQueue, ...stopping]);
    },
    isActive: (): boolean => stopping.size > 0 ||
      (profilerPromise !== null && (startedProfiler?.hasPendingWork ?? true))
  };
  hotCpuProfilerSlots.add(slot);
  return slot;
}

/** Sentinel key for the app-global main-process monitor in
 *  `hotCpuProfilerSyncHandlers` (window ids are positive). */
const MAIN_HOT_CPU_PROFILER_SYNC_KEY = -1;
let mainHotCpuProfilerSlot: HotCpuProfilerSlot | null = null;

/** Wire the main-process hot-CPU monitor once per process. The main
 *  process is app-global (not tied to any window), so its slot lives at
 *  module scope, keeps running when the library window closes, and
 *  stops on app quit.
 *
 *  MUST be called from app boot in EVERY role, not from
 *  `createMainWindow` — two boot paths never create a library window
 *  and would otherwise leave the main process unmonitored:
 *
 *  - Login-item boot runs tray-only on purpose (`wasLaunchedAtLogin()`
 *    in index.ts), and Settings opens through `createSettingsWindow`.
 *    Arming the feature from the tray has to work with no Library open
 *    — that unattended background burn is the case it exists for.
 *  - In split mode `createMainWindow` runs in the LIBRARY child
 *    process, so hanging the wiring off it would monitor the library
 *    and never the agent process that owns the tray, global hotkeys,
 *    and the capture pipeline.
 *
 *  Idempotent, so a redundant call is harmless. */
export function installMainProcessHotCpuMonitor(): void {
  if (mainHotCpuProfilerSlot !== null) return;

  const slot = createHotCpuProfilerSlot({
    target: "main",
    isReady: () => true,
    createProfiler: (config) =>
      createHotCpuProfilerForTarget({
        config,
        target: "main",
        hotCpuTarget: createMainProcessHotCpuTarget(isMainProcessStartupProfileActive)
      })
  });
  mainHotCpuProfilerSlot = slot;
  hotCpuProfilerSyncHandlers.set(MAIN_HOT_CPU_PROFILER_SYNC_KEY, slot.sync);
  slot.sync("main-profiler-wired");
}

function centeredWindowBoundsOnDisplay(
  width: number,
  height: number,
  display: Electron.Display
): { x: number; y: number } {
  const wa = display.workArea;
  return {
    x: Math.round(wa.x + Math.max(0, wa.width - width) / 2),
    y: Math.round(wa.y + Math.max(0, wa.height - height) / 2)
  };
}

function sourceDisplayForWindow(source: PlacementSource = {}): Electron.Display {
  if (
    source.sourceBounds !== undefined &&
    source.sourceBounds.width > 0 &&
    source.sourceBounds.height > 0
  ) {
    return screen.getDisplayMatching(source.sourceBounds);
  }
  const sourceWindow = (() => {
    if (source.sourceWindowId !== undefined) {
      return BrowserWindow.fromId(source.sourceWindowId);
    }
    const focused = BrowserWindow.getFocusedWindow();
    if (
      focused !== null &&
      focused !== undefined &&
      !focused.isDestroyed() &&
      !isFocusSinkWindow(focused)
    ) {
      return focused;
    }
    return libraryWindow;
  })();
  if (sourceWindow !== null && sourceWindow !== undefined && !sourceWindow.isDestroyed()) {
    return screen.getDisplayMatching(sourceWindow.getBounds());
  }
  return screen.getPrimaryDisplay();
}

export function positionSettingsWindowForSource(
  window: BrowserWindow,
  source: PlacementSource = {}
): void {
  const display = sourceDisplayForWindow(source);
  const bounds = window.getBounds();
  const position = centeredWindowBoundsOnDisplay(bounds.width, bounds.height, display);
  window.setPosition(position.x, position.y, false);
}

export function positionSizzleWindowForSource(
  window: BrowserWindow,
  source: PlacementSource = {}
): void {
  const display = sourceDisplayForWindow(source);
  const bounds = window.getBounds();
  const position = centeredWindowBoundsOnDisplay(bounds.width, bounds.height, display);
  window.setPosition(position.x, position.y, false);
}

export function positionAppDocumentWindowForSource(
  window: BrowserWindow,
  source: PlacementSource = {}
): void {
  const display = sourceDisplayForWindow(source);
  const bounds = window.getBounds();
  const position = centeredWindowBoundsOnDisplay(bounds.width, bounds.height, display);
  window.setPosition(position.x, position.y, false);
}

/**
 * Re-claim the Dock icon when the Library window is alive but the
 * activation policy has drifted to Accessory (NSUIElement). Safe to
 * call any time; a no-op when Library is closed (the dock-icon-tied-
 * to-Library invariant means no icon should exist) or when the dock
 * is already visible.
 *
 * Why this exists: `activateApp(otherPid)` (in capture-handlers.ts)
 * deactivates PwrSnap to return the user to whichever app was
 * frontmost before they triggered a capture. With our floating-level
 * panels (focus-sink, tray, float-over) in the window list, AppKit
 * periodically demotes our activation policy to Accessory as a
 * side-effect of that deactivation — which strips the Dock icon and
 * orphans the Library window (alive but unreachable from the Dock or
 * ⌘-Tab). The pre-existing `focus` handler on the Library window only
 * recovered when the Library itself re-focused, but once PwrSnap is
 * Accessory, clicking the Library doesn't re-focus PwrSnap (Accessory
 * apps don't auto-activate on window click) — so the recovery never
 * fired and the user was stuck.
 *
 * Calling `app.dock.show()` re-asserts Regular activation policy
 * WITHOUT activating PwrSnap (no focus theft from whatever app the
 * user is currently typing in). The Dock icon comes back, the
 * Library becomes reachable again via the Dock, and the user's
 * keyboard focus in Claude / Terminal / etc. is preserved.
 *
 * The `installDevelopmentDockIcon` call inside
 * `showDockWithDevelopmentIcon` paints the development icon only;
 * packaged builds keep the native bundled icon.
 */
export function reclaimDockIconIfLibraryAlive(options: { force?: boolean } = {}): void {
  if (process.platform !== "darwin") return;
  // Production E2E runs skip dock-icon claiming entirely (the
  // Playwright Electron binary shouldn't grab a Dock icon during
  // tests). The dedicated bug-fix spec opts in via `force: true` to
  // exercise the reclaim logic against a deliberately-stripped dock.
  if (isE2E() && options.force !== true) return;
  if (libraryWindow === null || libraryWindow.isDestroyed()) return;
  if (app.dock?.isVisible() === true) return;
  // We only reach here when the Library is alive but the Dock icon is
  // gone — the fingerprint of an AppKit Accessory demotion that orphans
  // the Library. Log it: it's the symptom users report as "the Library
  // disappeared from the Dock."
  // Which of our windows, if any, holds key as we catch the demotion.
  // `null` means nothing of ours does. A non-null value is NOT proof
  // PwrSnap is active: the focus-sink is a non-activating panel and can
  // be key while another app holds activation — and it may share the
  // Library's "PwrSnap" title, which is why `focusedIsLibrary` is
  // logged beside it.
  //
  // That distinction is the whole triage for "my PwrSnap window dove
  // under another app during the recording countdown". The reclaim
  // below re-asserts Regular activation POLICY and brings the Dock
  // tile back; it does not re-activate the app and it does not restore
  // z-order. Three different things, and a `dockVisibleAfter=true`
  // elsewhere in the log says nothing about the other two.
  const focused = BrowserWindow.getFocusedWindow();
  log.info(
    "reclaiming Dock icon — Library alive but Dock tile stripped (AppKit Accessory demotion)",
    {
      focusedWindowTitle: focused?.getTitle() ?? null,
      focusedIsLibrary: focused !== null && focused === libraryWindow
    }
  );
  showDockWithDevelopmentIcon();
}

/**
 * Race-proof companion to {@link reclaimDockIconIfLibraryAlive}.
 *
 * The Accessory demotion that strips the Library's Dock icon lands
 * ASYNCHRONOUSLY — tens to a few hundred ms after the capture overlays
 * show/hide. Worse, when PwrSnap was a BACKGROUND app the whole time
 * (the user triggered the capture from another app), it can demote
 * WITHOUT ever firing `did-resign-active`, so the app-level safety net
 * never runs. A single synchronous reclaim races the demotion and
 * loses: the Dock is still visible at reclaim time, the guard returns,
 * and the demotion then strips the icon with nothing left to catch it.
 *
 * Re-assert Regular policy at a spread of delays so we catch the
 * demotion whenever it lands within ~1s. Each attempt defers to
 * `reclaimDockIconIfLibraryAlive`, which no-ops once the Dock is back,
 * so the later attempts are harmless — no repeated `setActivationPolicy`
 * and no traffic-light flash. All attempts are deferred (no synchronous
 * call): re-asserting policy inside a Cocoa event handler can race
 * AppKit's own policy write.
 */
export function scheduleDockReclaim(): void {
  if (process.platform !== "darwin") return;
  for (const delayMs of [0, 120, 300, 600, 1000]) {
    setTimeout(() => reclaimDockIconIfLibraryAlive(), delayMs);
  }
}

/**
 * Return the live singleton Library window, or null when no library is
 * currently open. Callers that want to ENSURE the library exists
 * should use `createMainWindow()` (idempotent) instead.
 */
export function findMainLibraryWindow(): BrowserWindow | null {
  if (libraryWindow !== null && !libraryWindow.isDestroyed()) {
    return libraryWindow;
  }
  return null;
}

/**
 * Diagnostic: trace the Library window's load lifecycle so a slow first
 * paint is attributable to a specific phase instead of an opaque gap.
 * All deltas are ms from BrowserWindow construction. Cheap (a handful
 * of one-shot logs); kept on in every role since it also helps field
 * bug reports via the log file.
 *
 * Historical note: this is what localized the split-mode black-frame
 * cold open — `did-finish-load` landed fast but first paint didn't,
 * pointing past module loading to the renderer blocking on a Local
 * Storage lock shared with the agent process (fixed by relocating the
 * library's sessionData; see bootstrapApp in index.ts).
 */
function instrumentLibraryLoadTiming(window: BrowserWindow): void {
  const createdAt = Date.now();
  const ms = (): number => Date.now() - createdAt;
  const wc = window.webContents;
  const id = window.id;
  wc.on("did-start-loading", () => log.info("library wc did-start-loading", { id, ms: ms() }));
  wc.on("dom-ready", () => log.info("library wc dom-ready", { id, ms: ms() }));
  wc.once("did-finish-load", () => {
    log.info("library wc did-finish-load", { id, ms: ms() });
    // Cold-launch watchdog: tell the agent this window actually loaded
    // so it disarms. No-op outside the library role.
    signalLibraryWindowReady();
  });
  // DIAG (cold-launch race): a load that never starts/finishes is the
  // split-mode black-window symptom — surface every failure mode.
  wc.on("did-fail-load", (_e, code, desc, url) =>
    log.warn("library wc did-fail-load", { id, ms: ms(), code, desc, url })
  );
  wc.on("did-fail-provisional-load", (_e, code, desc, url) =>
    log.warn("library wc did-fail-provisional-load", { id, ms: ms(), code, desc, url })
  );
  wc.on("render-process-gone", (_e, details) =>
    log.warn("library wc render-process-gone", { id, ms: ms(), reason: details.reason })
  );
}

/**
 * Create the Library window if one doesn't already exist; otherwise
 * return the existing singleton. Idempotent — clicking "Open Library"
 * five times raises the same window five times rather than spawning
 * five copies.
 *
 * Owns the dock-icon lifecycle on macOS: shows the icon when the
 * library becomes ready/focused, hides it when the library is closed.
 * The app stays alive in the background via the tray.
 */
export function createMainWindow(): BrowserWindow {
  // Cold-launch diagnostics are split-mode-only: createMainWindow runs in
  // BOTH combined and library roles, but the black-window stall this
  // traces only exists when the library is a spawned child. Gating keeps
  // single-process logs byte-for-byte unchanged.
  const splitDiag = getRuntimeProcessRole() === "library";
  if (splitDiag) {
    // Synchronous breadcrumbs so a later main-thread stall still leaves
    // a trail of how far boot got.
    log.info("createMainWindow: entry", {
      hasExisting: libraryWindow !== null && !libraryWindow.isDestroyed()
    });
  }
  if (libraryWindow !== null && !libraryWindow.isDestroyed()) {
    return libraryWindow;
  }
  const windowsBounds = process.platform === "win32" ? initialWindowsLibraryBounds() : null;
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    ...(windowsBounds ?? macLibraryWindowBounds() ?? { width: 1440, height: 960 }),
    // Hosted macOS CI has a 1024x768 display. Let E2E keep its requested
    // viewport (including visual goldens) beyond the screen's work area.
    // The fixture opts in; packaged builds and ordinary launches cannot.
    enableLargerThanScreen:
      isE2E() && process.env.PWRSNAP_E2E_LARGER_THAN_SCREEN === "1" && !app.isPackaged,
    // Keep this well below the responsive toolbar/grid breakpoints
    // (≤1024 narrow through ≤560 tiny, ≤640 very-narrow, plus the grid's
    // <560px-pane cell floor) so the narrow layouts are reachable by
    // resizing the window — not only by docking DevTools (which shrinks
    // the renderer viewport while the window frame stays put). The old
    // 1200 floor made every breakpoint unreachable in normal use.
    minWidth: LIBRARY_WINDOW_MIN_WIDTH,
    minHeight: LIBRARY_WINDOW_MIN_HEIGHT,
    show: false,
    title: "PwrSnap",
    // Main Library window keeps the native menu visible on Windows.
    ...platformWindowChrome("visible"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });
  libraryWindow = window;
  if (process.platform === "win32") {
    wireWindowsLibraryBoundsPersistence(window);
  }

  // No-op unless PWRSNAP_STARTUP_PROFILE=1 — captures a renderer CPU
  // profile + heap snapshot covering library startup. Must attach
  // before loadRenderer so script evaluation is in the profile.
  attachRendererStartupProfiling(window, "library");
  const { webContents } = window;

  // History fences a document on navigation/renderer loss. Re-admit the
  // next preload epoch after every completed Library load, including reload.
  webContents.on("did-finish-load", () => {
    if (window.isDestroyed() || webContents.isDestroyed()) return;
    allowNextHotkeyRecorderDocument(webContents.id);
  });

  let rendererPid: number | null = null;
  const rendererHotCpuSlot = createHotCpuProfilerSlot({
    target: "renderer",
    isReady: () => rendererPid !== null && !window.isDestroyed() && !webContents.isDestroyed(),
    createProfiler: (config) =>
      createHotCpuProfilerForTarget({
        config,
        target: "renderer",
        hotCpuTarget: webContents
      })
  });
  hotCpuProfilerSyncHandlers.set(window.id, rendererHotCpuSlot.sync);
  // The main-process monitor is NOT wired here — it is app-global and
  // installed at boot for every role by `installMainProcessHotCpuMonitor`.
  // Backstop only, for windows created before/without that boot step.
  installMainProcessHotCpuMonitor();
  webContents.on("did-finish-load", () => {
    if (window.isDestroyed() || webContents.isDestroyed()) return;
    const pid = webContents.getOSProcessId();
    if (rendererPid !== null && rendererPid !== pid) void rendererHotCpuSlot.stop("renderer-replaced");
    rendererPid = pid;
    rendererHotCpuSlot.sync("renderer-loaded");
  });

  const target = rendererTarget();
  if (splitDiag) {
    log.info("createMainWindow: loading renderer", {
      id: window.id,
      kind: target.kind,
      target: target.kind === "url" ? target.url : target.path
    });
  }
  loadRenderer(window, target);
  if (splitDiag) {
    instrumentLibraryLoadTiming(window);
  }

  // `showWindowWhenReady` handles the Linux `ready-to-show`
  // unreliability (see window-show.ts for the why); on macOS the
  // `ready-to-show` path wins exactly as before. The onShow callback
  // runs on whichever fallback fires first so the dock claim lines up
  // with the moment the window becomes visible to the user.
  showWindowWhenReady(window, {
    label: "main",
    onShow: () => {
      // Claim the dock icon as soon as the library is on screen. On
      // macOS this flips activation policy → Regular; on other
      // platforms `app.dock` is undefined and this is a no-op.
      if (process.platform === "darwin" && !isE2E()) {
        showDockWithDevelopmentIcon();
      }
      // Split-mode library: the supervisor-spawned process is never
      // activated by Launch Services. Activate at the moment the window
      // actually paints (ready-to-show) so the user sees real content
      // come forward — not an empty black frame during the renderer's
      // cold load. No-op outside the library role / off darwin, so the
      // combined-mode boot is unaffected.
      activateForUserSurface();
    }
  });

  // Defensive re-claim: every focus on the library re-asserts the
  // dock icon. The `activateApp(previousAppPid)` call in the capture
  // flow (capture-handlers.ts) deactivates PwrSnap to return the user
  // to their previous app — that side-effect (in combination with our
  // persistent panel windows) periodically strips the dock icon's
  // representation. Re-claiming on the next Library focus puts it
  // back.
  //
  // BUT: macOS fires a CASCADE of focus events when the user
  // alt-tabs back to PwrSnap (window-key → window-main → app-active,
  // plus the focus-sink at floating level cascading down to Library).
  // Calling `app.dock?.show()` unconditionally on each one was
  // hammering `[NSApp setActivationPolicy:Regular]`, and every
  // policy-set call triggered AppKit to redraw the window
  // decorations — that's the 10× traffic-light flash users saw on
  // app refocus. Guard with `app.dock.isVisible()` so we only call
  // `show()` when the dock genuinely isn't visible (i.e. only
  // immediately after `activateApp()` stripped it). Subsequent
  // focus events become no-ops.
  window.on("focus", () => {
    if (process.platform !== "darwin") return;
    if (isE2E()) return;
    installDevelopmentDockIcon();
    if (app.dock?.isVisible()) return;
    showDockWithDevelopmentIcon();
  });

  // Lifecycle diagnostics — these helped track down the
  // "library closes after ~10s" bug, which turned out to be
  // a duplicate-instance issue, not a true window-close.
  window.on("close", () => log.info("main window close event", { id: window.id }));
  window.on("closed", () => {
    log.info("main window closed", { id: window.id });
    if (libraryWindow === window) libraryWindow = null;
    hotCpuProfilerSyncHandlers.delete(window.id);
    void rendererHotCpuSlot.stop("window-closed").finally(() => {
      hotCpuProfilerSlots.delete(rendererHotCpuSlot);
    });
    // Combined mode: no library = no dock icon; the tray keeps the
    // app alive and the user re-opens via right-click → "Open
    // Library". The split-mode library PROCESS keeps its Dock icon
    // instead — closing the window there behaves like any macOS
    // document app (process resident, Dock-click re-opens), so hiding
    // the icon would read as the app quitting when it didn't.
    if (process.platform === "darwin" && getRuntimeProcessRole() !== "library") {
      app.dock?.hide();
    }
  });
  webContents.on("render-process-gone", (_event, details) => {
    rendererPid = null;
    void rendererHotCpuSlot.stop("renderer-gone");
    log.warn("main window renderer crashed", { id: window.id, reason: details.reason });
  });
  window.webContents.on("unresponsive", () => {
    log.warn("main window renderer unresponsive", { id: window.id });
  });

  // Re-enable pinch zoom for the library window. Electron disables
  // visual zoom by default — and "disabled" means more than "no
  // zoom"; Chromium silently drops the synthetic ctrl+wheel events
  // for trackpad pinch entirely. Calling setVisualZoomLevelLimits
  // with a non-degenerate range re-enables event dispatch. The
  // Editor's onWheel preventDefaults before the browser actually
  // visual-zooms. See Electron docs:
  // https://www.electronjs.org/docs/latest/api/web-contents#contentssetvisualzoomlevellimitsminimumlevel-maximumlevel
  // and preload/index.ts for the matching webFrame call (which
  // applies on every renderer reload).
  // (1, 1) does NOT re-enable. Range must be non-degenerate.
  window.webContents.setVisualZoomLevelLimits(1, 3);

  if (splitDiag) {
    log.info("createMainWindow: returning", { id: window.id });
  }
  return window;
}

/**
 * Return the live singleton Settings window, or null when no Settings
 * window is currently open. Callers that want to ENSURE the window
 * exists should use `createSettingsWindow()` (idempotent) instead.
 */
export function findSettingsWindow(): BrowserWindow | null {
  if (settingsWindow !== null && !settingsWindow.isDestroyed()) {
    return settingsWindow;
  }
  return null;
}

function releaseSettingsHotkeyRecorderLease(
  ownerWindowId: number,
  ownerDocumentId: string,
  reason: "window-closed" | "renderer-gone" | "navigation" | "unresponsive"
): void {
  void bus
    .dispatch(
      "settings:endHotkeyRecording",
      { ownerWindowId, ownerDocumentId, reason },
      { principal: "bridge" }
    )
    .then((result) => {
      if (!result.ok && result.error.code !== "unknown_command") {
        log.warn("failed to release Settings hotkey recorder lease", {
          ownerWindowId,
          ownerDocumentId,
          reason,
          code: result.error.code,
          message: result.error.message
        });
      }
    });
}

function resumeSettingsHotkeyRecorderOwner(
  ownerWindowId: number,
  ownerDocumentId: string
): void {
  void bus
    .dispatch(
      "settings:resumeHotkeyRecordingOwner",
      { ownerWindowId, ownerDocumentId },
      { principal: "bridge" }
    )
    .then((result) => {
      if (!result.ok && result.error.code !== "unknown_command") {
        log.warn("failed to resume Settings hotkey recorder owner", {
          ownerWindowId,
          ownerDocumentId,
          code: result.error.code,
          message: result.error.message
        });
      }
    });
}

/**
 * Create a dedicated PwrSnap-owned approval surface for one local-agent
 * authorization request. The consent broker binds privileged commands to this
 * exact BrowserWindow id; arbitrary app windows cannot read or decide it.
 */
export function createLocalAgentConsentWindow(): BrowserWindow {
  const position = centeredWindowBoundsOnDisplay(
    LOCAL_AGENT_CONSENT_WINDOW_WIDTH,
    LOCAL_AGENT_CONSENT_WINDOW_HEIGHT,
    sourceDisplayForWindow({})
  );
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width: LOCAL_AGENT_CONSENT_WINDOW_WIDTH,
    height: LOCAL_AGENT_CONSENT_WINDOW_HEIGHT,
    minWidth: 520,
    minHeight: 560,
    show: false,
    alwaysOnTop: true,
    title: "Authorize Local Agent - PwrSnap",
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });

  loadRenderer(window, rendererTarget("local-agent-consent"));
  showWindowWhenReady(window, {
    label: `local-agent-consent/${window.id}`,
    onShow: () => {
      if (process.platform === "darwin") {
        showDockWithDevelopmentIcon();
        app.focus({ steal: true });
      }
      window.moveTop();
      window.show();
      window.focus();
    }
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    log.warn("local agent consent renderer crashed", {
      id: window.id,
      reason: details.reason
    });
  });
  return window;
}

/**
 * Create the Settings window if one doesn't already exist; otherwise
 * return the existing singleton. Idempotent — clicking "Open Settings"
 * five times raises the same window five times rather than spawning
 * five copies.
 *
 * Caller can append `&page=<id>` to the URL hash via `extraHash` if it
 * wants to deep-link a specific sidebar page; otherwise the renderer
 * defaults to "ai" via `useActivePage`.
 *
 * Note: the Settings window does NOT auto-size to content, so the
 * `setMinimumSize(0, 0)` rule (see tray / float-over) does not apply
 * here.
 */
export function createSettingsWindow(
  extraHash?: string,
  options: PlacementSource = {}
): BrowserWindow {
  if (settingsWindow !== null && !settingsWindow.isDestroyed()) {
    return settingsWindow;
  }
  const display = sourceDisplayForWindow(options);
  const width = Math.min(SETTINGS_WINDOW_WIDTH, display.workArea.width);
  const height = Math.min(SETTINGS_WINDOW_HEIGHT, display.workArea.height);
  const position = centeredWindowBoundsOnDisplay(width, height, display);
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width,
    height,
    minWidth: 720,
    minHeight: 480,
    show: false,
    title: "PwrSnap Settings",
    // Settings has no use for File/Edit/View — hide the native menu on Windows.
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });
  settingsWindow = window;
  let unresponsiveDocumentId: string | null = null;

  const fenceCurrentDocument = (
    reason: "window-closed" | "renderer-gone" | "navigation" | "unresponsive"
  ): void => {
    unresponsiveDocumentId = null;
    const ownerDocumentId = fenceHotkeyRecorderDocument(window.webContents.id);
    if (ownerDocumentId === null) return;
    releaseSettingsHotkeyRecorderLease(window.id, ownerDocumentId, reason);
  };
  window.webContents.on("did-finish-load", () => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return;
    unresponsiveDocumentId = null;
    allowNextHotkeyRecorderDocument(window.webContents.id);
  });

  loadRenderer(window, rendererTarget("settings", extraHash));

  showWindowWhenReady(window, { label: "settings" });

  window.on("close", () => {
    log.info("settings window close event", { id: window.id });
    fenceCurrentDocument("window-closed");
  });
  window.on("closed", () => {
    log.info("settings window closed", { id: window.id });
    if (settingsWindow === window) settingsWindow = null;
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    log.warn("settings window renderer crashed", { id: window.id, reason: details.reason });
    fenceCurrentDocument("renderer-gone");
  });
  window.webContents.on("unresponsive", () => {
    log.warn("settings window renderer unresponsive", { id: window.id });
    const ownerDocumentId = currentHotkeyRecorderDocument(window.webContents.id);
    if (ownerDocumentId === null) return;
    unresponsiveDocumentId = ownerDocumentId;
    releaseSettingsHotkeyRecorderLease(window.id, ownerDocumentId, "unresponsive");
  });
  window.webContents.on("responsive", () => {
    const ownerDocumentId = unresponsiveDocumentId;
    if (ownerDocumentId === null) return;
    unresponsiveDocumentId = null;
    log.info("settings window renderer responsive", { id: window.id });
    resumeSettingsHotkeyRecorderOwner(window.id, ownerDocumentId);
  });
  window.webContents.on(
    "did-start-navigation",
    (_event, _url, isInPlace, isMainFrame) => {
      // A full navigation replaces the renderer document, so fence its IPC
      // identity before the new document can load. In-page navigation keeps
      // the same document; React cleanup owns its exact session end.
      if (isMainFrame && !isInPlace) {
        fenceCurrentDocument("navigation");
      }
    }
  );

  return window;
}

export function findSizzleWindow(): BrowserWindow | null {
  if (sizzleWindow !== null && !sizzleWindow.isDestroyed()) return sizzleWindow;
  return null;
}

export function createSizzleWindow(
  extraHash?: string,
  options: PlacementSource = {}
): BrowserWindow {
  if (sizzleWindow !== null && !sizzleWindow.isDestroyed()) {
    return sizzleWindow;
  }
  const position = centeredWindowBoundsOnDisplay(
    SIZZLE_WINDOW_WIDTH,
    SIZZLE_WINDOW_HEIGHT,
    sourceDisplayForWindow(options)
  );
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width: SIZZLE_WINDOW_WIDTH,
    height: SIZZLE_WINDOW_HEIGHT,
    minWidth: 880,
    minHeight: 560,
    show: false,
    title: "PwrSnap Sizzle Reels",
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });
  sizzleWindow = window;
  wireSizzleCloseBarrier(window);

  loadRenderer(window, rendererTarget("sizzle", extraHash));
  showWindowWhenReady(window, { label: "sizzle" });

  window.on("closed", () => {
    if (sizzleWindow === window) sizzleWindow = null;
  });
  return window;
}

function appDocumentTitle(kind: AppDocumentKind): string {
  return `PwrSnap ${APP_DOCUMENT_TITLES[kind]}`;
}

/** One of PwrSnap's own windows, named the way the Window menu lists it. */
export type OpenAppWindow = { window: BrowserWindow; label: string };

/**
 * The windows a person opened and can switch between — Library, Settings,
 * Sizzle Reels, Logs and the document windows — for the Window menu on
 * Linux and Windows (macOS draws its own list). Chrome that is not a
 * destination (tray popover, float-over, region selector, recording HUD and
 * frame, the focus sink) is left out by construction: only the singletons
 * this module tracks are read. Hidden windows are skipped.
 */
export function listOpenAppWindows(): OpenAppWindow[] {
  const candidates: Array<[BrowserWindow | null | undefined, string]> = [
    [libraryWindow, "Library"],
    [settingsWindow, "Settings"],
    [sizzleWindow, "Sizzle Reels"],
    [logsWindow, "Logs"],
    ...[...burstReviewWindows.values()].map((w): [BrowserWindow, string] => [w, "Burst Review"]),
    ...APP_DOCUMENT_KINDS.map(
      (kind): [BrowserWindow | undefined, string] => [
        appDocumentWindows.get(kind),
        APP_DOCUMENT_TITLES[kind]
      ]
    )
  ];
  return candidates.flatMap(([window, label]) =>
    window !== null && window !== undefined && !window.isDestroyed() && window.isVisible()
      ? [{ window, label }]
      : []
  );
}

const appWindowFocusOrder = new AppWindowFocusOrder<BrowserWindow>();

/** A window a person opened and can switch to: the singletons
 *  `listOpenAppWindows` reads, regardless of visibility. */
function isAppDestinationWindow(window: BrowserWindow): boolean {
  if (
    window === libraryWindow ||
    window === settingsWindow ||
    window === sizzleWindow ||
    window === logsWindow
  ) {
    return true;
  }
  for (const doc of appDocumentWindows.values()) if (doc === window) return true;
  for (const review of burstReviewWindows.values()) if (review === window) return true;
  return false;
}

function activateWindowState(window: BrowserWindow): ActivateWindowState {
  if (window.isDestroyed() || !isAppDestinationWindow(window)) return "gone";
  if (window.isMinimized()) return "minimized";
  // Deliberately NOT `isVisible()`. On macOS Electron reports false for a
  // window another app fully covers (and for every window while the app is
  // hidden), which is exactly the state a Dock click starts from. Nothing
  // ever `hide()`s a destination window, so a live, unminimized one is one
  // the user can come back to.
  return "visible";
}

/**
 * Remember which destination window the user focused last, so a Dock
 * click can bring THAT one back (see app-window-focus-order.ts). Install
 * once, before any window exists.
 */
export function installAppWindowFocusTracking(): void {
  app.on("browser-window-focus", (_event, window) => {
    if (!isAppDestinationWindow(window)) return;
    if (appWindowFocusOrder.noteFocused(window)) {
      window.once("closed", () => appWindowFocusOrder.forget(window));
    }
  });
}

/**
 * Raise the window a Dock click or a relaunch should bring back: the
 * destination window focused most recently, falling back to the Library
 * (created if needed). Returns the window raised.
 */
export function raiseWindowForAppActivate(): BrowserWindow {
  const window =
    appWindowFocusOrder.pickForActivate(activateWindowState) ??
    findMainLibraryWindow() ??
    createMainWindow();
  if (window.isMinimized()) window.restore();
  if (!window.isVisible()) window.show();
  window.focus();
  return window;
}

export function showAppDocumentWindow(
  kind: AppDocumentKind,
  options: PlacementSource = {}
): BrowserWindow {
  const existing = appDocumentWindows.get(kind);
  if (existing !== undefined && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    positionAppDocumentWindowForSource(existing, options);
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return existing;
  }

  const position = centeredWindowBoundsOnDisplay(
    APP_DOCUMENT_WINDOW_WIDTH,
    APP_DOCUMENT_WINDOW_HEIGHT,
    sourceDisplayForWindow(options)
  );
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width: APP_DOCUMENT_WINDOW_WIDTH,
    height: APP_DOCUMENT_WINDOW_HEIGHT,
    minWidth: 640,
    minHeight: 480,
    show: false,
    title: appDocumentTitle(kind),
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });
  appDocumentWindows.set(kind, window);

  loadRenderer(window, rendererTarget("document", `kind=${kind}`));

  showWindowWhenReady(window, { label: `document/${kind}` });

  window.on("close", () => log.info("document window close event", { id: window.id, kind }));
  window.on("closed", () => {
    log.info("document window closed", { id: window.id, kind });
    if (appDocumentWindows.get(kind) === window) appDocumentWindows.delete(kind);
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    log.warn("document window renderer crashed", { id: window.id, kind, reason: details.reason });
  });
  window.webContents.on("unresponsive", () => {
    log.warn("document window renderer unresponsive", { id: window.id, kind });
  });

  return window;
}

/**
 * Open (or focus) the Burst Review window for one stopped burst. Lives in
 * the process that owns the recorder and the burst's stills (the agent in
 * split mode). `onClose` decides whether the window may close: it returns
 * a promise of `true` to let it go, `false` to keep it open.
 */
export function showBurstReviewWindow(
  burstId: string,
  guard: {
    /** Synchronous: must this close be confirmed? (Never while quitting —
     *  a prevented close aborts the app's quit.) */
    needsConfirm: () => boolean;
    /** Ask; resolves true to let the window close. */
    confirm: (window: BrowserWindow) => Promise<boolean>;
    /** The window is gone, however it went. */
    onClosed: () => void;
  }
): BrowserWindow {
  const existing = burstReviewWindows.get(burstId);
  if (existing !== undefined && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore();
    if (!existing.isVisible()) existing.show();
    existing.focus();
    return existing;
  }
  const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const width = Math.min(BURST_REVIEW_WINDOW_WIDTH, display.workArea.width - 80);
  const height = Math.min(BURST_REVIEW_WINDOW_HEIGHT, display.workArea.height - 80);
  const position = centeredWindowBoundsOnDisplay(width, height, display);
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width,
    height,
    minWidth: 720,
    minHeight: 520,
    show: false,
    title: "PwrSnap Burst Review",
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: themedWebPreferences()
  });
  burstReviewWindows.set(burstId, window);
  loadRenderer(window, rendererTarget("burst-review", `burst=${encodeURIComponent(burstId)}`));
  showWindowWhenReady(window, { label: "burst-review" });

  let closeApproved = false;
  window.on("close", (event) => {
    if (closeApproved || !guard.needsConfirm()) return;
    event.preventDefault();
    void guard
      .confirm(window)
      // A confirm that cannot be asked must not trap the window open.
      .catch(() => true)
      .then((ok) => {
        if (!ok || window.isDestroyed()) return;
        closeApproved = true;
        window.close();
      });
  });
  window.on("closed", () => {
    if (burstReviewWindows.get(burstId) === window) burstReviewWindows.delete(burstId);
    guard.onClosed();
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    log.warn("burst review renderer crashed", { id: window.id, reason: details.reason });
  });
  return window;
}

/** Look up an open Burst Review window by id, for window-modal Save sheets. */
export function findBurstReviewWindow(burstId: string): BrowserWindow | null {
  const window = burstReviewWindows.get(burstId);
  return window !== undefined && !window.isDestroyed() ? window : null;
}

/** Close a burst's review window without asking (the session ended). */
export function closeBurstReviewWindow(burstId: string): void {
  const window = burstReviewWindows.get(burstId);
  burstReviewWindows.delete(burstId);
  if (window !== undefined && !window.isDestroyed()) window.destroy();
}

/** Open or focus the library process's singleton live Logs window. */
export function showLogsWindow(options: PlacementSource = {}): BrowserWindow {
  if (logsWindow !== null && !logsWindow.isDestroyed()) {
    if (logsWindow.isMinimized()) logsWindow.restore();
    positionAppDocumentWindowForSource(logsWindow, options);
    if (!logsWindow.isVisible()) logsWindow.show();
    logsWindow.focus();
    return logsWindow;
  }

  const position = centeredWindowBoundsOnDisplay(
    LOGS_WINDOW_WIDTH,
    LOGS_WINDOW_HEIGHT,
    sourceDisplayForWindow(options)
  );
  const preferences = themedWebPreferences();
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    x: position.x,
    y: position.y,
    width: LOGS_WINDOW_WIDTH,
    height: LOGS_WINDOW_HEIGHT,
    minWidth: 700,
    minHeight: 500,
    show: false,
    title: "PwrSnap Logs",
    ...platformWindowChrome("hidden"),
    backgroundColor: getStartupBackgroundColor(),
    webPreferences: {
      ...preferences,
      // Keep the file discoverable even if the initial logs:read IPC call
      // itself fails — exactly the moment the user most needs the path.
      additionalArguments: [
        ...(preferences.additionalArguments ?? []),
        `--pwrsnap-log-file-path=${JSON.stringify(getMainLogFilePath() ?? "")}`
      ]
    }
  });
  logsWindow = window;

  loadRenderer(window, rendererTarget("logs"));
  showWindowWhenReady(window, { label: "logs" });

  window.on("closed", () => {
    if (logsWindow === window) logsWindow = null;
    log.debug("logs window closed", { id: window.id });
  });
  window.webContents.on("render-process-gone", (_event, details) => {
    log.warn("logs window renderer crashed", { id: window.id, reason: details.reason });
  });
  window.webContents.on("unresponsive", () => {
    log.warn("logs window renderer unresponsive", { id: window.id });
  });
  log.debug("logs window created", { id: window.id });
  return window;
}

/**
 * Height the tray popover is CONSTRUCTED at, before the renderer's
 * ResizeObserver corrects it.
 *
 * 440 on macOS and Windows: a touch shorter than the worst-case content
 * height, corrected within a frame of the renderer's first layout. Those
 * platforms pre-warm the popover at boot, so the constructor frame is already
 * corrected long before a user can see it.
 *
 * Taller on Linux, for a reason that is about pre-warm rather than about
 * Wayland. Linux does NOT pre-warm (the native menu is the primary surface
 * there), so the first open races the renderer's mount.
 * `toggleLinuxTrayPopover` waits for one measurement before showing, but that
 * wait has a deadline — and if the deadline wins, the window is shown at
 * whatever it was constructed at. At 440 that clips the bottom rows off; at
 * 880 it does not.
 *
 * It is also a hedge on `setContentSize`, which Electron documents as "may
 * not work" on Wayland because "some window managers restrict programmatic
 * window resizing". Measured on Electron 41.10.7 it DOES work — against a
 * headless weston 10, against mutter 46 headless (GNOME's window manager), and
 * on sway 1.9, where the real popover went from this 880 frame to the 302 its
 * renderer measured: the renderer's own `window.innerHeight` — the real
 * viewport, not a cached echo — follows every `setContentSize`, identically to
 * X11. It stays a hedge because `getContentSize` cannot be used to check at
 * runtime (it echoes the requested value on every backend; see
 * linux-window-placement.ts) and because the first-open deadline below can win
 * the race. So the constructor frame stays the last size the popover is
 * guaranteed to have.
 *
 * The trade is deliberate and asymmetric: a refused resize renders the content
 * at the top of a taller transparent window — some dead area below it that
 * still hit-tests — which is worth more than a popover with its bottom rows
 * clipped off.
 *
 * 880 is the pre-video ceiling `TRAY_HEIGHT_MAX` was raised from, so it fits
 * every shape the popover had before the 6-card video grid.
 */
export const TRAY_POPOVER_HEIGHT_DEFAULT = 440;
export const TRAY_POPOVER_HEIGHT_LINUX = 880;

export function trayPopoverConstructedHeight(platform: NodeJS.Platform): number {
  return platform === "linux" ? TRAY_POPOVER_HEIGHT_LINUX : TRAY_POPOVER_HEIGHT_DEFAULT;
}

export function createTrayWindow(): BrowserWindow {
  // Phase 1.7 refinement: drop transparent:true, switch vibrancy from
  // 'under-window' to 'popover' (the macOS-native NSPopover material
  // that Raycast / Linear use). Native popover material renders
  // correctly across multi-monitor setups and avoids the Intel-iGPU
  // black-background regression that plagued transparent+vibrancy
  // combos. backgroundColor stays fully transparent so the popover
  // material shows through — around the edges only: `.ps-tray` paints
  // an opaque body (library.css), so the material frames the popover
  // rather than tinting it.
  //
  // 2026-05-04: `type: 'panel'` — Electron PR #34388 wires NSPanel +
  // NSWindowStyleMaskNonactivatingPanel under this option. This is
  // the macOS primitive every menubar capture tool (CleanShot X,
  // Shottr, SnagIt) uses to keep its tray popover from activating
  // the owning app on show. Without this, every show()/focus() on
  // the tray window made PwrSnap the frontmost app, and when the
  // user clicked an item and the tray hid, Cocoa cascaded focus to
  // the next-key window of our app — the Library — popping it
  // unexpectedly into view. The non-activating panel never makes
  // the app frontmost, so there's no cascade target. PR #40307
  // (Electron 28+) additionally suppressed the
  // `activateIgnoringOtherApps` call on `focus()` for panel
  // windows, so even calls inside our render path can't accidentally
  // re-activate the app.
  // macOS: NSPanel (non-activating) + the popover vibrancy material draw the
  // rounded window; the renderer's opaque `.ps-tray` body sits inside it.
  // Windows has no NSPanel/vibrancy equivalent, so it gets a
  // plain frameless, transparent, always-on-top window and the renderer paints
  // the rounded popover surface itself. (Native window shadow doesn't apply to
  // transparent Windows windows — acceptable for now.)
  //
  // ⚠️  ON LINUX THIS IS NOT A TRAY-ANCHORED POPOVER. The tray's primary
  // surface there is a native `setContextMenu` menu (`traySurfaceForPlatform`
  // in tray.ts has the four-part reason); production reaches this window only
  // from that menu's "Show Last Capture…" row (`toggleLinuxTrayPopover`),
  // which places it under the pointer on X11 and leaves placement to the
  // compositor on Wayland. `showTrayPopoverForE2E` also drives it under xvfb —
  // where tray-sizing.spec.ts and the zoom-remeasure specs run — at a fixed
  // point on the primary display. Do not read "the Linux E2E tray popover
  // works" as "the Linux tray popover works on Wayland"; xvfb is X11, and
  // there is no indicator driving it.
  const macChrome =
    process.platform === "darwin"
      ? ({ type: "panel", vibrancy: "popover", visualEffectState: "active" } as const)
      : ({ transparent: true } as const);
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    ...macChrome,
    // Regular-width fallback until the renderer publishes the profile for
    // this display. The resize channel may shrink it to the compact width.
    width: TRAY_WIDTH_REGULAR_DIP,
    // See `trayPopoverConstructedHeight` — 440 everywhere the renderer's
    // ResizeObserver is trusted to correct it, taller on Linux where it
    // might not be able to.
    height: trayPopoverConstructedHeight(process.platform),
    show: false,
    frame: false,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: true,
    backgroundColor: "#00000000",
    webPreferences: {
      ...themedWebPreferences(),
      // Never throttle the popover renderer. Chromium delivers
      // MediaQueryList `change` events — the zoom self-detection
      // trigger in TrayMenu.tsx — during the rendering-update steps,
      // which are throttled/paused for backgrounded or occluded
      // renderers. The tray spends most of its life hidden
      // (prewarmed at boot), and a session zoom change while hidden
      // must still remeasure before the next show; with default
      // throttling the dpr-change event can defer until (or past)
      // the show, leaving the first paint at a stale size. Also
      // de-flakes the zoom E2E on starved CI runners, where even a
      // *shown* popover's rendering updates can lag for seconds.
      backgroundThrottling: false
    }
  });
  // ⚠️  IMPORTANT — load-bearing for the renderer's resize-to-fit IPC
  // (see wireTrayResizeChannel in tray.ts). When a BrowserWindow is
  // constructed with explicit width/height, Electron records those
  // values as the IMPLICIT MINIMUM SIZE. Subsequent setContentSize
  // calls on macOS NSPanels (`type: 'panel'`) silently clamp at that
  // minimum — the call returns without error, but the content area
  // never grows or shrinks past the constructor frame. Symptom: the
  // popover is stuck at 440×440, with rows clipped off the bottom
  // even though the renderer is reporting the correct height over
  // IPC. The fix is to immediately lift the min size to 0×0 so the
  // resize handler is free to set whatever the renderer measured.
  // Same trick is used in apps/desktop/e2e/fixtures/electron-app.ts
  // for the same reason (test fixture wants to shrink the window
  // below its initial frame).
  window.setMinimumSize(0, 0);
  // Hide from the macOS Window menu. The tray popover is conceptually
  // a popover, not a window — letting it appear as another "PwrSnap"
  // entry in the menu would confuse the user.
  window.excludedFromShownWindowsMenu = true;

  window.setWindowButtonVisibility?.(false);
  window.setMenuBarVisibility(false);
  loadRenderer(window, rendererTarget("tray"));

  // Disable pinch-to-zoom on the trackpad — the popover's a fixed-
  // layout UI, no legitimate reason to scale it on a gesture.
  // setVisualZoomLevelLimits is per-webContents and does NOT
  // propagate through the session, so it's safe to apply here
  // without affecting the library window.
  //
  // We deliberately do NOT call `setZoomFactor` to reset zoom.
  // Electron stores zoomFactor per-origin in the session's
  // HostZoomMap, and library + tray load from the same origin
  // (the dev server URL or `file://` in prod), so any setZoomFactor
  // call here would propagate to the library and reset its zoom
  // along with ours. The resize handler in tray.ts compensates by
  // multiplying renderer-measured CSS pixels by the current
  // zoomFactor before calling setContentSize, so the popover sizes
  // correctly at any zoom level the session happens to be at.
  window.webContents.setVisualZoomLevelLimits(1, 1);

  // Note: blur-dismiss is wired in tray.ts (with the 120ms debounce +
  // DevTools / cursor-bounds guards). createTrayWindow stays a pure
  // factory.
  return window;
}

/**
 * Anchor the popover to the tray icon.
 *
 * ⚠️  Never called on Linux in production, and cannot be: its only input is
 * `tray.getBounds()`, which Electron declares `@platform darwin,win32`. Even
 * with a rectangle to work from, `setPosition` is inert under Wayland — a
 * client cannot place its own windows there. That is half of why the Linux
 * tray is a native menu (see `traySurfaceForPlatform` in tray.ts); the
 * non-darwin arm below is Windows-only in practice.
 */
function clampTrayPopoverAxis(
  desired: number,
  workStart: number,
  workExtent: number,
  windowExtent: number,
  margin: number
): number {
  const minWithMargin = workStart + margin;
  const maxWithMargin = workStart + workExtent - windowExtent - margin;
  if (maxWithMargin >= minWithMargin) {
    return Math.round(Math.min(Math.max(desired, minWithMargin), maxWithMargin));
  }
  // When the popover is wider or taller than the margined work area, clamp to
  // [workStart, max(workStart, workStart + workExtent - windowExtent)] so the
  // leading edge never spills into the menu bar or onto an adjacent monitor.
  const maxUnmargined = Math.max(workStart, workStart + workExtent - windowExtent);
  return Math.round(Math.min(Math.max(desired, workStart), maxUnmargined));
}

export function positionTrayWindow(window: BrowserWindow, trayBounds: Rectangle): void {
  const winBounds = window.getBounds();
  // getDisplayMatching is more accurate than getDisplayNearestPoint for
  // tray icons on right-side displays whose origin x is large.
  const display = screen.getDisplayMatching(trayBounds);
  const margin = 4;
  const wa = display.workArea;
  // Horizontally center on the tray icon on both platforms; the clamp below
  // keeps it on-screen near the right edge where the Windows tray lives.
  const x = Math.round(trayBounds.x + trayBounds.width / 2 - winBounds.width / 2);
  // Vertical anchor differs: macOS's menubar is at the top, so the popover
  // drops straight down from the icon. The Windows system tray sits at the
  // bottom-right, so the popover rises ABOVE the taskbar (the work area
  // already excludes it). No Linux case — see the note above.
  const y =
    process.platform === "darwin"
      ? Math.round(trayBounds.y + trayBounds.height + margin)
      : wa.y + wa.height - winBounds.height - margin;
  // Clamp inside the work area so the popover never spills off-screen on
  // narrow displays or with the tray icon near the right edge.
  const clampedX = clampTrayPopoverAxis(x, wa.x, wa.width, winBounds.width, margin);
  const clampedY = clampTrayPopoverAxis(y, wa.y, wa.height, winBounds.height, margin);
  window.setPosition(clampedX, clampedY, false);
}

export function createFloatOverWindow(): BrowserWindow {
  // Sized to fit the standard variant of the toast until the renderer's
  // ResizeObserver posts the exact content height.
  const width = FLOAT_OVER_WIDTH_REGULAR_DIP;
  const height = 700;

  // `type: 'panel'` — same rationale as the tray. The float-over is
  // a transient toast; we don't want any of its show()/focus()/
  // moveTop() calls to activate PwrSnap and trigger a focus cascade
  // back to the Library window. The non-activating panel guarantees
  // the app stays in the background regardless of what we call on
  // this window. macOS-only; Windows/Linux use transparent + alwaysOnTop
  // + showInactive() (the latter in float-over.ts).
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    width,
    height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: true,
    // Use the native window shadow so the visible shadow can extend
    // outside the BrowserWindow without enlarging the transparent
    // hit-test region around the toast.
    hasShadow: true,
    // The renderer draws every corner itself. macOS and Windows 11 round
    // a frameless window's corners by default, which the toast's own
    // 14px radius hid, but the same window reshaped into the 18px dock
    // had all four corners cut: the tab at the top and the ⋮ tab at the
    // bottom read as one canoe-shaped sliver. Construction-only.
    roundedCorners: false,
    webPreferences: {
      ...themedWebPreferences(),
      // Never throttle — the parked (pseudo-hidden) toast must keep
      // delivering MediaQueryList `change` events so the zoom
      // self-detection in FloatOverHost.tsx can remeasure before the
      // next show. Same rationale + comment as createTrayWindow.
      backgroundThrottling: false
    }
  });
  // ⚠️  Same gotcha as createTrayWindow — see that function's comment
  // for the full story. Lifting the implicit minimum size to 0×0
  // is what allows the renderer's `float-over:resize` IPC (handled
  // in float-over.ts/wireFloatOverResizeChannel) to actually move
  // the content area; without this, setContentSize is silently
  // clamped to the constructor's `width`/`height` floor.
  window.setMinimumSize(0, 0);
  // Hide from the macOS Window menu. The float-over is a transient
  // toast (and now stays parked off-screen between captures via
  // float-over.ts/parkOffScreen — `isVisible()` is `true` forever
  // after first show), so without this it would appear as a permanent
  // "PwrSnap Toast" entry in the Window menu.
  window.excludedFromShownWindowsMenu = true;

  // Floating level (NSWindowLevel 3) — the macOS-native level for
  // persistent toasts/HUDs (CleanShot X, Shottr, Loom, macshot all
  // use this). Sits above ordinary app windows but below
  // screen-saver-level overlays like our region selector — important
  // because Phase 3 of the choreography plan pre-shows the float-
  // over UNDER the selector, then hides the selector to reveal it.
  //
  // Earlier this was `pop-up-menu` (level 101). Apple's documentation
  // discourages levels above screen-saver for non-screen-saver
  // windows, and `pop-up-menu` is described as "above legitimate
  // menus" — wrong feel for a persistent panel. The level switch is
  // load-bearing for the pre-show choreography (selector at
  // screen-saver covers floating; the reverse would not work).
  if (process.platform === "darwin") {
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } else {
    // Windows/Linux have no NSWindowLevel tiers or Spaces — a plain
    // always-on-top is the closest equivalent.
    window.setAlwaysOnTop(true);
  }
  window.setMenuBarVisibility(false);
  loadRenderer(window, rendererTarget("float-over"));

  // See createTrayWindow for the full story. Block pinch-zoom
  // (per-webContents, doesn't leak to library) but leave session-
  // wide zoomFactor alone — the resize handler in float-over.ts
  // converts CSS pixels → DIP via the current zoomFactor so the
  // toast sizes correctly even if the user zoomed in the library.
  window.webContents.setVisualZoomLevelLimits(1, 1);

  // Note: positioning + show are owned by `float-over.ts` so they
  // re-run on every capture (workArea may have shifted between shows,
  // and `ready-to-show` only fires on the FIRST load — subsequent
  // `loadURL` calls don't re-fire it). The window is constructed
  // hidden; `showFloatOverForCapture` anchors + shows it.

  return window;
}

/**
 * Floating recording-controller HUD (Fast Video Capture, issue #64).
 * Shown only while the recorder is active — created when state
 * transitions out of `idle`, destroyed when it returns to `idle` /
 * `ready` / `failed`. Carries the countdown digits during the
 * pre-roll, then a Stop + Cancel pair plus a live duration timer.
 *
 * Same NSPanel construction model as the float-over toast so it
 * never steals focus from the app the user is recording. Anchored
 * top-center of the active display by `recording-controller.ts`
 * (positioning lives next to the show/hide policy, not here).
 */
export function createRecordingControllerWindow(): BrowserWindow {
  // Tight defaults for the recording phase. The countdown phase
  // grows to ~220×180; the renderer posts a resize over IPC when it
  // flips between phases. setMinimumSize(0,0) below lifts the
  // implicit constructor floor so subsequent setContentSize calls
  // actually land (see CLAUDE.md "BrowserWindow sizing" note).
  const width = 280;
  const height = 60;
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    type: "panel",
    width,
    height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: true,
    webPreferences: themedWebPreferences()
  });
  // Required after construction — every popover that resizes via
  // setContentSize at runtime needs this to lift the implicit min
  // size (see CLAUDE.md "BrowserWindow sizing" + tray/float-over
  // notes). Without it, switching from recording-phase to countdown-
  // phase gets silently clamped at 280×60.
  window.setMinimumSize(0, 0);
  window.excludedFromShownWindowsMenu = true;
  window.setAlwaysOnTop(true, "floating");
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.setMenuBarVisibility(false);
  // Hide this window from EVERY screen capture — our own SCStream,
  // macOS screencapture, QuickTime, third-party recorders. Maps to
  // NSWindow.sharingType = .none under the hood.
  //
  // Why per-window content protection instead of SCContentFilter PID
  // exclusion:
  //   - The PID approach excluded the HUD's renderer process, but
  //     also broke recording any OTHER PwrSnap window (Library,
  //     Settings) because Electron may share renderers across
  //     BrowserWindows — the daemon happily erased the recording
  //     subject from the captured frame because it shared a PID.
  //   - PID exclusion also depends on getOSProcessId() returning a
  //     real PID at filter-build time. If the HUD's renderer was
  //     still booting, we sent an empty exclude list and the HUD
  //     painted into the capture.
  //   - setContentProtection is a per-window flag set BEFORE the
  //     window ever shows, so there's no race and no "wrong window"
  //     collateral damage. Also makes the HUD invisible to OTHER
  //     recorders running alongside us — a property we couldn't get
  //     from our own filter no matter how clever it was.
  window.setContentProtection(true);
  loadRenderer(window, rendererTarget("recording-controller"));
  window.webContents.setVisualZoomLevelLimits(1, 1);
  return window;
}

/**
 * The macOS permission guide: a small panel beside System Settings holding
 * the running app bundle as a file drag (see `capture/permission-guide.ts`).
 *
 * Same posture as the recording HUD, for a related reason: System Settings
 * must stay the active app while the user drags into it, so the panel is
 * non-activating (`focusable: false`, shown inactive) and floats above
 * another app's window. Transparent, because the card draws a notch that
 * points at the list; the native shadow follows the painted shape. Content
 * protected, so a capture taken while it is up never contains it.
 */
export function createPermissionGuideWindow(size: { width: number; height: number }): BrowserWindow {
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    type: "panel",
    width: size.width,
    height: size.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    hasShadow: true,
    roundedCorners: false,
    webPreferences: themedWebPreferences()
  });
  // The renderer reports its height and main resizes to it — lift the
  // implicit constructor minimum or that resize is silently clamped (see
  // AGENTS.md "BrowserWindow sizing").
  window.setMinimumSize(0, 0);
  window.excludedFromShownWindowsMenu = true;
  window.setAlwaysOnTop(true, "floating");
  // System Settings can be on another Space, or full screen; the panel has
  // to be wherever it is, or the user is left looking at Settings alone.
  window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  window.setMenuBarVisibility(false);
  // Deliberately NOT content-protected, unlike the recording HUD: this panel
  // is up only while capture is blocked, so it can never land in our own
  // take, and users need to screenshot it to ask for help.
  loadRenderer(window, rendererTarget("permission-guide"));
  window.webContents.setVisualZoomLevelLimits(1, 1);
  return window;
}

/**
 * Click-through overlay that draws the tangerine frame around the
 * recorded rect for the life of a video capture (see
 * `recording/recording-frame.ts` for the lifecycle and
 * `recording/recording-frame-geometry.ts` for where it goes).
 *
 * Constructed at the plan's bounds rather than sized afterwards: the
 * rect is known at preflight and never changes for a session, so there
 * is no resize-to-content dance here and no `setContentSize` to be
 * clamped. `setMinimumSize(0, 0)` is still called because a small
 * region can be narrower than whatever floor Electron inferred, and a
 * mid-session display change re-plans through `setBounds`.
 */
export function createRecordingFrameWindow(bounds: {
  x: number;
  y: number;
  width: number;
  height: number;
}): BrowserWindow {
  const window = new BrowserWindow({
    ...linuxSquareCorners(),
    // Non-activating panel, same rationale as the float-over: nothing
    // this window does may pull focus away from the app the user is
    // recording.
    ...(process.platform === "darwin" ? { type: "panel" as const } : {}),
    x: bounds.x,
    y: bounds.y,
    width: bounds.width,
    height: bounds.height,
    show: false,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    focusable: false,
    // ⚠️  Never `true`. A native window shadow around a transparent
    // frame paints a dark halo on all four sides of the recorded
    // region — the opposite of the "blended, no scrim" brief.
    hasShadow: false,
    webPreferences: themedWebPreferences()
  });
  window.setMinimumSize(0, 0);
  window.excludedFromShownWindowsMenu = true;
  // The overlay sits directly over the user's content for minutes at a
  // time. It must never eat a click, so this is set once at
  // construction and never flipped — unlike the HUD, which toggles it
  // per phase because its Stop button has to be hittable.
  window.setIgnoreMouseEvents(true);
  if (process.platform === "darwin") {
    window.setAlwaysOnTop(true, "floating");
    window.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } else {
    window.setAlwaysOnTop(true);
  }
  window.setMenuBarVisibility(false);
  // On macOS this is load-bearing: it is what makes the `straddle`
  // posture legal, letting the glow kiss the inside of the rect without
  // reaching the file. On Windows it is defence in depth only — FFmpeg
  // gdigrab reads the desktop DC, so the geometry (strictly outside the
  // rect) is what actually protects the capture there. Do not let a
  // future change trade the outset geometry away on the strength of
  // this call.
  window.setContentProtection(true);
  loadRenderer(window, rendererTarget("recording-frame"));
  window.webContents.setVisualZoomLevelLimits(1, 1);
  return window;
}
