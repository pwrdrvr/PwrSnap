import { useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  canStartRecordingAttempt,
  desktopFileManagerName,
  EVENT_CHANNELS,
  popoverDensityForWorkArea,
  popoverWidthCss,
  type CaptureInvocationOrigin,
  type CaptureRecord,
  type HotkeyRegistrationStatusSnapshot,
  type HotkeySettingKey,
  type RecordingState
} from "@pwrsnap/shared";
import { PwrSnapMark, PwrSnapWordmark } from "../shared/BrandMark";
import { CopyButton, resolveImageCopyCards } from "../shared/CopyButton";
import { useExportStrategy } from "../shared/useExportStrategy";
import { HoverAutoplayVideo } from "../shared/HoverAutoplayVideo";
import { usePresetRenderMetrics } from "../shared/usePresetRenderMetrics";
import { Kbd } from "../shared/Primitives";
import { TrashArmButton } from "../shared/TrashArmButton";
import { useHotkeys } from "../shared/useHotkeys";
import { recordedAudioTracks } from "../shared/useMp4ExportAudio";
import { VideoExportPresetsPanel } from "../shared/VideoExportPresetsPanel";
import { useSurfaceCopyShortcuts } from "../shared/useSurfaceCopyShortcuts";
import { AppUpdateRow } from "../update/AppUpdateRow";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import {
  cacheUrl,
  dispatch,
  dispatchInteractiveCapture,
  startCaptureDrag,
  subscribe
} from "../../lib/pwrsnap";
import { copyImagePreset, copyImagePresetPath } from "../../lib/clipboard-copy";
import { useLibrary } from "../../lib/useLibrary";
import {
  activeTrayHotkeyKeys,
  TRAY_MODE_HOTKEY
} from "./tray-hotkey-presentation";

function fmtTrayDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0s";
  const mins = Math.floor(seconds / 60);
  const secs = (seconds - mins * 60).toFixed(1);
  if (mins === 0) return `${secs}s`;
  return `${mins}m ${secs}s`;
}

function trayPopoverLayout(workArea?: { widthDip: number; heightDip: number }): {
  density: "regular" | "compact";
  widthCss: number;
} {
  const widthDip =
    workArea?.widthDip ??
    (typeof window.screen?.availWidth === "number" ? window.screen.availWidth : null);
  const heightDip =
    workArea?.heightDip ??
    (typeof window.screen?.availHeight === "number" ? window.screen.availHeight : null);
  return {
    density: popoverDensityForWorkArea({ widthDip, heightDip }),
    widthCss: popoverWidthCss({
      kind: "tray",
      workAreaWidthDip: widthDip,
      workAreaHeightDip: heightDip,
      zoomFactor: window.pwrsnapApi?.getZoomFactor?.() ?? 1
    })
  };
}

/** The capture toolbar under the headline row: one row of icon buttons
 *  for the capture modes Quick Capture does not already cover. Region and
 *  Window have no button here because Quick Capture is both (click a
 *  window, drag an area); their global hotkeys still work. All Screens is
 *  two buttons, one per output, rather than one tile with a remembered
 *  `N×` / `1×` toggle: there is no hidden state to read before a click.
 *
 *  Each button names itself with `aria-label`; the fast tooltip
 *  (`data-tip` / `data-tip-detail` / `data-tip-keys`) describes it. A
 *  chord shows only while it is bound and registered. */
type TrayTool = "full" | "allSplit" | "allStitched" | "timed";

/** Snaps in the Recent strip, newest first. */
const RECENT_STRIP_COUNT = 5;

// presetMetrics moved to features/shared/CopyButton.tsx in Phase C.5
// of the library three-state plan so DetailRail can use it too.

function TrayToolIcon({ kind }: { kind: TrayTool }) {
  const common = {
    viewBox: "0 0 24 24",
    width: 18,
    height: 18,
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.6,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true
  };
  switch (kind) {
    case "full":
      return (
        <svg {...common}>
          <rect x="3" y="4" width="18" height="14" rx="1.5" />
          <path d="M9 21h6" />
        </svg>
      );
    case "allSplit":
      // A stack of pictures: several images, saved as one Library group.
      // Echoes the Library's group badge (a card with one behind it), so
      // the button and the tile it makes read alike.
      return (
        <svg {...common}>
          <path d="M7 5.5V4.8A1.3 1.3 0 0 1 8.3 3.5h11.4A1.3 1.3 0 0 1 21 4.8v8.4a1.3 1.3 0 0 1-1.3 1.3H19" />
          <rect x="3" y="7.5" width="16" height="12" rx="1.3" />
          <path d="M3.6 18l4.4-4.4 3.2 3 2.4-2.2 4.8 4" />
          <circle cx="14.8" cy="11" r="1.1" />
        </svg>
      );
    case "allStitched":
      // One wide picture across a dashed seam: a single stitched image.
      return (
        <svg {...common}>
          <rect x="2" y="5" width="20" height="14" rx="1.5" />
          <path d="M12 5v14" strokeDasharray="1.4 1.8" />
          <path d="M2.8 17.5l6-5.5 4.5 3.6 3-2.6 4.8 4" />
          <circle cx="17.5" cy="9" r="1.1" />
        </svg>
      );
    case "timed":
      return (
        <svg {...common}>
          <circle cx="12" cy="13" r="7" />
          <path d="M12 13V9M9 3h6M19 6l-1.5 1.5" />
        </svg>
      );
  }
}

export function TrayMenubar() {
  return (
    <div className="tray-menubar">
      <div className="tray-menubar__l">
        <span style={{ color: "var(--text-primary)", fontWeight: 700 }}>
          {desktopFileManagerName(window.pwrsnapApi?.platform)}
        </span>
        <span>File</span>
        <span>Edit</span>
        <span>View</span>
        <span>Go</span>
      </div>
      <div className="tray-menubar__r">
        <span>92%</span>
        <span className="tray-menubar__pwrsnap">
          <span className="tray-menubar__pwrsnap-mark">
            <PwrSnapMark size={12} />
          </span>
          <span className="tray-menubar__pwrsnap-dot" />
        </span>
        <span style={{ color: "var(--text-primary)" }}>Tue 9:42</span>
      </div>
    </div>
  );
}

function relativeTime(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (diffSec < 5) return "just now";
  if (diffSec < 60) return `${diffSec}s ago`;
  const diffMin = Math.round(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffH = Math.round(diffMin / 60);
  if (diffH < 24) return `${diffH}h ago`;
  return new Date(then).toLocaleDateString();
}

// formatBytes moved to features/shared/CopyButton.tsx (used internally
// by presetMetrics there; not exported separately).

export function TrayMenu() {
  const shortcutPlatform = rendererShortcutPlatform();
  const { rows } = useLibrary();
  const hotkeys = useHotkeys();
  const [registrationStatus, setRegistrationStatus] =
    useState<HotkeyRegistrationStatusSnapshot | null>(null);
  const [registrationStatusRefresh, setRegistrationStatusRefresh] = useState(0);
  // The Recent strip picks which snap the section below it shows. A pick
  // holds only while the newest snap is the one it was made under: a new
  // capture brings the section back to the newest, without an effect.
  const [picked, setPicked] = useState<{ id: string; newestId: string } | null>(null);
  const newest: CaptureRecord | undefined = rows[0];
  const pickedRow =
    picked !== null && picked.newestId === newest?.id
      ? rows.slice(0, RECENT_STRIP_COUNT).find((row) => row.id === picked.id)
      : undefined;
  const lastSnap: CaptureRecord | undefined = pickedRow ?? newest;
  const recentStrip = rows.slice(0, RECENT_STRIP_COUNT);
  const lastSnapIsVideo = lastSnap?.kind === "video";
  const [recordingState, setRecordingState] = useState<RecordingState | null>(null);
  // Skip the image render-metrics IPC for video captures — the
  // sharp-based preset pipeline returns nothing for `.mp4`, and the
  // tray's video branch uses GIF / MP4 export buttons instead of the
  // Low / Med / High clipboard cards anyway.
  const exportStrategy = useExportStrategy();
  const lastSnapMetrics = usePresetRenderMetrics(
    lastSnap !== undefined && !lastSnapIsVideo ? lastSnap.id : null,
    lastSnap !== undefined && !lastSnapIsVideo ? lastSnap.edits_version : null
  );
  // Live display count drives the `×N` / `×1` badges on the two All
  // Screens buttons and the split button's tooltip.
  // One-shot fetch on mount — the tray window persists for the app's
  // lifetime, but if the user hotplugs a monitor we'd rather show a
  // stale label than ping main on every render. Hotplug accuracy can
  // come back later via a `display-added` / `display-removed`
  // broadcast subscription.
  const [displayCount, setDisplayCount] = useState<number>(1);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const result = await dispatch("system:listDisplays", {});
      if (!cancelled && result.ok) setDisplayCount(result.value.displays.length);
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    void dispatch("recording:state", {}).then((result) => {
      if (!cancelled && result.ok) setRecordingState(result.value);
    });
    const off = window.pwrsnapApi?.on(EVENT_CHANNELS.recordingState, (payload) => {
      const next = payload as RecordingState;
      // The tray's gate reads only the phase. Audio meters share this
      // event but should not rerender the resident tray popover.
      setRecordingState((current) => current?.phase === next.phase ? current : next);
    });
    return () => {
      cancelled = true;
      off?.();
    };
  }, []);

  // An unresolved or failed `recording:state` must not disable the button.
  // The tray popover is kept resident for first-click latency, so this
  // mount happens once per process: treating `null` as "cannot record"
  // left the button dead for the whole process lifetime after one failed
  // dispatch, and dead for the round-trip on every cold open. Main gates
  // the attempt itself (`capture-video-handler`), so the safe default for
  // "we do not know yet" is to let the click through.
  const canRecordVideo =
    recordingState?.phase === undefined || canStartRecordingAttempt(recordingState);

  const hotkeyFingerprint = Object.values(hotkeys).join("\u0000");
  useEffect(() => {
    let cancelled = false;
    void dispatch("settings:hotkeyStatus", {}).then((result) => {
      if (!cancelled && result.ok) setRegistrationStatus(result.value);
    });
    return () => {
      cancelled = true;
    };
  }, [hotkeyFingerprint, registrationStatusRefresh]);

  // A retry can change registration state without changing persisted settings.
  // The tray BrowserWindow is reused, so refresh whenever it becomes visible.
  useEffect(() => {
    const refreshWhenVisible = (): void => {
      if (document.visibilityState === "visible") {
        setRegistrationStatusRefresh((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", refreshWhenVisible);
    return () => document.removeEventListener("visibilitychange", refreshWhenVisible);
  }, []);

  useEffect(() => subscribe(EVENT_CHANNELS.hotkeyStatusChanged, () => {
    setRegistrationStatusRefresh((value) => value + 1);
  }), []);
  const activeHk = (key: HotkeySettingKey): string[] =>
    activeTrayHotkeyKeys(hotkeys, registrationStatus, key, shortcutPlatform);
  // `data-tip-keys` takes the chord as one string, written the way the
  // platform writes it (`⌘⇧L` on macOS, `Ctrl+Shift+L` elsewhere).
  // Undefined (no chip) when the chord is unbound or not registered.
  const tipKeys = (keys: string[]): string | undefined =>
    keys.length > 0 ? keys.join(shortcutPlatform === "darwin" ? "" : "+") : undefined;
  const quickHk = activeHk("quickCapture");
  const videoHk = activeHk("videoCapture");
  // Open Library is UNBOUND by default, so the header button's tooltip
  // has to read live from settings rather than hard-coding a chord.
  // (It used to advertise a flat "(⌘⇧L)" that main never registered —
  // the button worked, the chord did nothing.) `activeHk` returns [] both
  // when it's unbound and when registration failed, so the tooltip only
  // ever promises a chord the OS actually handed us.
  const openLibraryKeys = tipKeys(activeHk("openLibrary"));

  // Measure the popover's natural content height and tell main to
  // setContentSize the BrowserWindow to match. Mirrors the float-
  // over toast's pattern in FloatOverHost.tsx: an `inline-block`
  // outer wrapper that's content-sized in both axes, observed via
  // ResizeObserver and measured with `getBoundingClientRect`.
  //
  // Why an OUTER inline-block wrapper, not the .ps-tray container
  // itself: `.ps-tray` carries `overflow: hidden` (rounded-corner
  // clipping against the transparent BrowserWindow), so does
  // `body`, and inside that nested overflow:hidden chain Chromium
  // starts returning the *clipped* extent rather than the natural
  // content for both `getBoundingClientRect().height` AND
  // `scrollHeight`. Read it back into the observer and the popover
  // gets stuck at whatever short size we first posted. An
  // `inline-block` wrapper SITTING OUTSIDE the clipped element is
  // content-sized by layout (inline-block sizes to its content in
  // both axes) and isn't affected — the parent's overflow only
  // clips painting, not layout. gBCR on it returns the natural
  // height regardless of how main is currently sizing the window.
  //
  // The float-over uses this same pattern (see FloatOverHost.tsx,
  // `contentRef` on a `display: inline-block; width: 100%` wrapper)
  // and ships without any of the workarounds we'd previously stacked
  // on the tray (font-ready re-measures, image-load handlers,
  // child-coord tricks). Keeping the two surfaces structurally
  // identical means a fix to either flows naturally to the other.
  //
  // Hard floor + ceiling sit in main (`tray.ts` clamps 200–880), so
  // a renderer-side measurement bug can't shrink the popover to
  // nothing or grow it off-screen.
  //
  // ONE deliberate asymmetry with the float-over: the toast also caps
  // its OWN height (`--fo-max-h`) and scrolls its middle, because when
  // it measures past main's clamp the window clips the bottom and
  // takes the footer's Discard / Dismiss / Edit with it. The measurer
  // itself is unchanged and still identical on both surfaces — the cap
  // is published by the host, not computed here. The tray has no such
  // cap because its content is structurally bounded (a fixed capture
  // row, one preview, one hotkey list) while the toast's grows with
  // whatever the model wrote and however many tags came back. If a
  // tray section ever becomes genuinely unbounded, copy the float-over
  // pattern rather than raising the ceiling again — and do NOT derive
  // the cap from the window's own size (see FloatOverHost.tsx).
  const containerRef = useRef<HTMLDivElement | null>(null);
  const initialLayout = trayPopoverLayout();
  useLayoutEffect(() => {
    const el = containerRef.current;
    if (el === null) return;
    let posted: { width: number; height: number } | null = null;
    let positionedWorkArea: { widthDip: number; heightDip: number } | undefined;
    const post = (force = false): void => {
      const layout = trayPopoverLayout(positionedWorkArea);
      el.dataset.popoverDensity = layout.density;
      el.style.width = `${layout.widthCss}px`;
      const rect = el.getBoundingClientRect();
      const target = Math.ceil(rect.height);
      if (!force && posted?.width === layout.widthCss && posted.height === target) return;
      posted = { width: layout.widthCss, height: target };
      // Direct IPC — same shape as FloatOverHost.tsx. The earlier
      // version of this code dispatched a `pwrsnap:tray:resize`
      // CustomEvent that a sibling `<TrayResizeForwarder/>` (with
      // `useEffect`) listened for and forwarded over IPC. That had
      // a race: `useLayoutEffect` here fires BEFORE `useEffect`
      // anywhere, so the first post was dispatched before the
      // forwarder's listener was attached and got dropped. In
      // production, follow-up ResizeObserver fires usually rescued
      // it; in the E2E harness (faster, more stable layout) the
      // observer didn't re-fire and the popover got stuck at its
      // 440×440 constructor frame. Calling the preload API directly
      // removes the race entirely.
      window.pwrsnapApi?.requestTrayResize?.({
        width: layout.widthCss,
        height: target
      });
    };
    post();
    const offWorkArea = window.pwrsnapApi?.on(
      EVENT_CHANNELS.trayWorkAreaChanged,
      (payload) => {
        if (payload === null || typeof payload !== "object") return;
        const { widthDip, heightDip } = payload as { widthDip?: unknown; heightDip?: unknown };
        if (
          typeof widthDip !== "number" ||
          !Number.isFinite(widthDip) ||
          widthDip <= 0 ||
          typeof heightDip !== "number" ||
          !Number.isFinite(heightDip) ||
          heightDip <= 0
        ) return;
        positionedWorkArea = { widthDip, heightDip };
        post();
      }
    );
    const ro = new ResizeObserver(() => post());
    ro.observe(el);
    // Zoom self-detection. The session zoom factor can change out
    // from under us — the user presses ⌘+ in the library (View-menu
    // zoomIn/zoomOut roles) and Chromium's HostZoomMap propagates the
    // new factor to every webContents on the same origin, including
    // this popover. When that happens we must re-post even if our
    // CSS-pixel measurement is unchanged, because main's CSS→DIP
    // conversion multiplies by the new zoomFactor. Neither of the
    // other candidate triggers works: the ResizeObserver above stays
    // silent when the wrapper's CSS height lands on the same value
    // (`.ps-tray` has a fixed CSS width, so zoom often doesn't
    // reflow at all), and main's `zoom-changed` event is mouse-
    // wheel-only — it does NOT fire for setZoomFactor / zoomLevel /
    // HostZoomMap propagation (verified empirically; see
    // docs/solutions/2026-07-15-popover-zoom-remeasure-dpr.md).
    // The page-visible signal that always moves with effective zoom
    // is window.devicePixelRatio (displayScale × pageZoom): a
    // matchMedia resolution query fires `change` whenever it does.
    // The query is pinned to the current value, so re-arm after
    // every fire. (Display-scale changes also land here — the forced
    // re-post is a no-op in main when the DIP result is unchanged.)
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = (): void => {
      armDprQuery();
      post(true);
    };
    const armDprQuery = (): void => {
      // jsdom (unit tests) doesn't implement matchMedia — same guard
      // every other matchMedia call site in the renderer carries.
      if (typeof window.matchMedia !== "function") return;
      dprQuery?.removeEventListener("change", onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    armDprQuery();
    return () => {
      ro.disconnect();
      offWorkArea?.();
      dprQuery?.removeEventListener("change", onDprChange);
    };
  }, []);

  const onCapture = (
    origin: CaptureInvocationOrigin,
    mode: "auto" | "timed"
  ): void => {
    void dispatchInteractiveCapture(origin, mode);
  };
  const onCaptureFullScreen = (): void => {
    // Omit displayId so main resolves to the display the cursor is on.
    // Lets the renderer stay ignorant of display geometry — no
    // round-trip to enumerate before clicking.
    void dispatch("capture:fullScreen", {});
  };
  const onCaptureAllScreens = (mode: "split" | "stitched"): void => {
    void dispatch("capture:allScreens", { mode });
  };
  const onCaptureVideo = (): void => {
    // Mirrors the videoCapture global hotkey: opens the auto-mode
    // selector, then records what the user picks. Fire-and-forget — the
    // recording lifecycle surfaces via the events:recording:* broadcasts.
    if (canRecordVideo) void dispatch("capture:videoInteractive", {});
  };
  // Badges only say something when there is more than one display: with
  // one, both All Screens buttons make the same single image.
  const multiDisplay = displayCount > 1;
  const trayTools: ReadonlyArray<{
    kind: TrayTool;
    label: string;
    tip: string;
    detail: string;
    keys: string | undefined;
    badge?: string;
    onClick: () => void;
  }> = [
    {
      kind: "full",
      label: "Capture full screen",
      tip: "Full screen",
      detail: "The display under the pointer",
      keys: tipKeys(activeHk(TRAY_MODE_HOTKEY.full)),
      onClick: onCaptureFullScreen
    },
    {
      kind: "allSplit",
      label: "Capture all screens as a group, one image per display",
      tip: "All screens, as a group",
      detail: multiDisplay
        ? `One image per display: ${displayCount} images in one Library group`
        : // One display saves an ordinary snap (main makes no group of one).
          "One image per display",
      // The All Screens hotkey captures stitched, so its chord belongs
      // on the stitched button, never this one.
      keys: undefined,
      ...(multiDisplay ? { badge: `×${displayCount}` } : {}),
      onClick: () => onCaptureAllScreens("split")
    },
    {
      kind: "allStitched",
      label: "Capture all screens as one stitched image",
      tip: "All screens, one image",
      detail: "Every display stitched side by side into a single image",
      keys: tipKeys(activeHk(TRAY_MODE_HOTKEY.allStitched)),
      ...(multiDisplay ? { badge: "×1" } : {}),
      onClick: () => onCaptureAllScreens("stitched")
    },
    {
      kind: "timed",
      label: "Timed capture",
      tip: "Timed capture",
      detail: "Counts down 5 seconds, then opens Quick Capture",
      keys: tipKeys(activeHk(TRAY_MODE_HOTKEY.timed)),
      badge: "5s",
      onClick: () => onCapture("tray.timed", "timed")
    }
  ];
  const onCopyLastSnap = (
    preset: "low" | "med" | "high"
  ): ReturnType<typeof copyImagePreset> | undefined => {
    if (lastSnap === undefined) return undefined;
    return copyImagePreset(lastSnap.id, preset);
  };
  // One card list for the cards and their shortcuts, so ⌘1–⌘3 cannot
  // copy a rung its card shows as unavailable.
  const lastSnapCopyCards =
    lastSnap === undefined || lastSnapIsVideo
      ? []
      : resolveImageCopyCards({
          widthPx: lastSnap.width_px,
          heightPx: lastSnap.height_px,
          devicePixelRatio: lastSnap.device_pixel_ratio,
          byteSize: lastSnap.byte_size,
          strategy: exportStrategy,
          metrics: lastSnapMetrics,
          platform: window.pwrsnapApi?.platform
        });
  useSurfaceCopyShortcuts({
    assetKind: lastSnap?.kind ?? null,
    enabled: lastSnap !== undefined,
    platform: shortcutPlatform,
    onShortcut: (shortcut) => {
      if (lastSnap === undefined) return;
      if (shortcut.kind === "image") {
        if (lastSnap.kind !== "image") return;
        const card = lastSnapCopyCards.find((c) => c.preset === shortcut.preset);
        if (card === undefined || card.disabled) return;
        void copyImagePreset(lastSnap.id, shortcut.preset);
        return;
      }
      if (lastSnap.kind !== "video") return;
      // No `audio`: main fills it from the saved MP4 audio preference —
      // the same value this popover's MP4 toggles write — so ⌘4–⌘6
      // cannot ship a track the grid shows as off.
      void dispatch("clipboard:copyVideoFile", {
        captureId: lastSnap.id,
        format: shortcut.format,
        preset: shortcut.preset
      });
    }
  });

  return (
    <div
      ref={containerRef}
      data-popover-density={initialLayout.density}
      style={{ display: "inline-block", width: `${initialLayout.widthCss}px` }}
    >
    <div className="ps-tray">
      <div className="ps-tray__hdr">
        <div className="ps-tray__brand">
          <PwrSnapMark size={16} />
          <span className="ps-tray__brand-name">
            <PwrSnapWordmark />
          </span>
        </div>
        <div className="ps-tray__hdr-actions">
          <button
            className="ps-tray__hdr-btn ps-tray__hdr-btn--word"
            type="button"
            // The tooltip adds the chord to the word.
            data-tip="Open Library"
            data-tip-keys={openLibraryKeys}
            onClick={() => { void dispatch("library:focus", {}); }}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M4 5a2 2 0 0 1 2-2h4l1.5 2H18a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2Z" />
              <path d="M4 9h16" />
            </svg>
            {/* Said, not just drawn: the Library is where every snap
                goes, and a bare folder glyph did not say so. */}
            <span className="ps-tray__hdr-word" aria-hidden="true">Library</span>
            <span className="sr-only">Open Library</span>
          </button>
          <button
            className="ps-tray__hdr-btn"
            type="button"
            data-tip="Settings"
            onClick={() => { void dispatch("settings:open", {}); }}
          >
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.9 2.9l-.1-.1a1.6 1.6 0 0 0-1.8-.3 1.6 1.6 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.6 1.6 0 0 0-1-1.5 1.6 1.6 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.9-2.9l.1-.1a1.6 1.6 0 0 0 .3-1.8 1.6 1.6 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.6 1.6 0 0 0 1.5-1 1.6 1.6 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.9-2.9l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.9 2.9l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.6 1.6 0 0 0-1.5 1Z" />
            </svg>
            <span className="sr-only">Open Settings</span>
          </button>
          <span className="ps-tray__hdr-sep" aria-hidden="true" />
          <div className="ps-tray__status">
            <span className="ps-tray__status-dot" />
            IDLE
          </div>
        </div>
      </div>

      {/* Renders nothing unless a downloaded update (or a failed
          install) is waiting. Sits in the chrome stack, directly under
          the header and above Quick Capture, so the offer is the first
          thing in the popover's body without ever displacing the
          app's primary verb. The popover measures its own content and
          resizes, so the extra strip costs nothing when absent. */}
      <AppUpdateRow variant="tray" />

      {/* The headline row: the app's two verbs, side by side. Quick
          Capture (orange fill) is the default snap — smart auto-mode that
          picks a window on click and an area on drag, so Region and Window
          need no button of their own. Record (accent outline) opens the
          same selector and records what you pick. They share one row so
          the popover spends its height on the Recent section below. */}
      <div className="ps-tray__headline">
        <button
          className="ps-tray__quick"
          type="button"
          onClick={() => onCapture("tray.quick_capture", "auto")}
        >
          <span className="ps-tray__quick-l">
            <span className="ps-tray__quick-eyebrow">Quick Capture</span>
            <span className="ps-tray__quick-sub">
              Click a window, or drag to snap an area
            </span>
          </span>
          <span className="ps-tray__quick-hk">
            {quickHk.length > 0
              ? quickHk.map((k, i) => <Kbd key={`${k}-${i}`}>{k}</Kbd>)
              : null}
          </span>
        </button>

        <button
          className="ps-tray__record"
          type="button"
          disabled={!canRecordVideo}
          data-tip="Record video"
          data-tip-detail="Click a window, or drag an area to record"
          onClick={onCaptureVideo}
        >
          <span className="ps-tray__record-l">
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <rect x="3" y="6" width="13" height="12" rx="2" />
              <path d="m16 10 5-3v10l-5-3z" />
            </svg>
            Record
          </span>
          {videoHk.length > 0 ? (
            <span className="ps-tray__record-hk">
              {videoHk.map((k, i) => <Kbd key={`${k}-${i}`}>{k}</Kbd>)}
            </span>
          ) : null}
        </button>
      </div>

      <div className="ps-tray__tools" role="group" aria-label="More ways to capture">
        {trayTools.map((tool) => (
          <button
            key={tool.kind}
            className="ps-tool"
            type="button"
            aria-label={tool.label}
            data-tip={tool.tip}
            data-tip-detail={tool.detail}
            data-tip-keys={tool.keys}
            onClick={tool.onClick}
          >
            <TrayToolIcon kind={tool.kind} />
            {tool.badge !== undefined ? (
              <span className="ps-tool__badge" aria-hidden="true">{tool.badge}</span>
            ) : null}
          </button>
        ))}
      </div>

      {lastSnap !== undefined && (
        <>
          <div className="ps-tray__divider" />
          {/* Last snap — bigger preview + Low/Med/High copy buttons,
              identical visual treatment to the post-capture float-
              over toast (uses the shared .fo__copy-btn styles). The
              dimensions + bytes update per preset so the user knows
              what they're about to paste; ⌘1/⌘2/⌘3 dispatch the
              same clipboard:copy verb the toast does. */}
          <div className="ps-tray__last">
            <div className="ps-tray__last-hdr">
              <span className="ps-tray__last-eyebrow">
                Recent
                <span className="ps-tray__last-meta">
                  {" · "}
                  {relativeTime(lastSnap.captured_at)} · {lastSnap.width_px}×{lastSnap.height_px}
                  {lastSnapIsVideo && lastSnap.video !== null && lastSnap.video !== undefined
                    ? ` · ${fmtTrayDuration(lastSnap.video.durationSec)}`
                    : ""}
                </span>
              </span>
              <button
                type="button"
                className="ps-tray__last-all"
                onClick={() => { void dispatch("library:focus", {}); }}
              >
                All in Library
                <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </button>
            </div>
            <div className="ps-tray__last-preview">
              {lastSnapIsVideo ? (
                /* Video preview — hover-autoplay on top of native
                   controls (matches the Library card UX). `muted`
                   is required for `<video>.play()` to succeed
                   without a prior user gesture; the user can
                   click the volume control to hear sound. */
                <HoverAutoplayVideo
                  key={lastSnap.id}
                  captureId={lastSnap.id}
                  video={lastSnap.video}
                />
              ) : (
                // The picture is the door, as on the toast: a click opens
                // it full size in the Library.
                <img
                  src={cacheUrl(lastSnap.id, 800, "webp", lastSnap.edits_version)}
                  alt={lastSnap === newest ? "Last snap" : `${lastSnapIsVideo ? "Recording" : "Snap"} · ${relativeTime(lastSnap.captured_at)}`}
                  className="ps-tray__last-open-img"
                  onClick={() => {
                    void dispatch("library:openInLibrary", { captureId: lastSnap.id });
                  }}
                />
              )}
              {/* Open full size — hands off to the Library window (Focus
                  mode + Stage), the same verb as the toast's Open. Not
                  "Edit": most people want to SEE the snap bigger. The
                  tray popover auto-hides when the Library takes focus. */}
              <button
                className="ps-tray__last-edit"
                type="button"
                data-tip="Open full size"
                data-tip-detail="View, mark up, crop"
                onClick={() => {
                  void dispatch("library:openInLibrary", { captureId: lastSnap.id });
                }}
              >
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M15 3h6v6" />
                  <path d="M9 21H3v-6" />
                  <path d="M21 3l-7 7" />
                  <path d="M3 21l7-7" />
                </svg>
                Open
              </button>
              <TrashArmButton
                key={`trash-${lastSnap.id}`}
                className="ps-tray__last-trash"
                onConfirm={() => {
                  setPicked(null);
                  void dispatch("library:delete", { id: lastSnap.id });
                }}
                testId="tray-last-trash"
              />
            </div>
            {recentStrip.length > 1 ? (
              <div className="ps-tray__strip" role="group" aria-label="Recent snaps">
                {recentStrip.map((row) => {
                  const current = row.id === lastSnap.id;
                  const label = `${row.kind === "video" ? "Recording" : "Snap"} · ${relativeTime(row.captured_at)}`;
                  return (
                    <button
                      key={row.id}
                      type="button"
                      className={`ps-tray__strip-t${current ? " is-current" : ""}`}
                      aria-pressed={current}
                      aria-label={label}
                      data-tip={label}
                      onClick={() => {
                        if (newest !== undefined) setPicked({ id: row.id, newestId: newest.id });
                      }}
                    >
                      {row.kind === "video" ? (
                        <span className="ps-tray__strip-v" aria-hidden="true">
                          <svg viewBox="0 0 24 24" width="10" height="10" fill="currentColor" aria-hidden="true">
                            <path d="M7 4v16l13-8z" />
                          </svg>
                        </span>
                      ) : (
                        <img src={cacheUrl(row.id, 240, "webp", row.edits_version)} alt="" draggable={false} />
                      )}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {lastSnapIsVideo && lastSnap.video !== null && lastSnap.video !== undefined ? (
              /* Video export grid — same 6-card chrome (GIF L/M/H +
                 MP4 L/M/H) the library DetailRail renders. Each card
                 supports click-to-copy + FILE-chip copy-path + FILE-
                 chip drag-out via `clipboard:copyVideoFile` /
                 `copyVideoPath` / `startVideoDrag`. The panel owns
                 its own hooks; we just hand it a captureId.

                 Wrapper is a plain block (NOT `.ps-tray__last-copy`
                 which imposes a 3-col grid) — the grid component
                 renders two `.psl__copy-row-group` children that
                 each impose their own 3-col grid via
                 `.psl__copy-row`. The CSS module ships from
                 library.css and is loaded by app.css for every
                 stage. */
              <div className="ps-tray__last-export">
                <VideoExportPresetsPanel
                  captureId={lastSnap.id}
                  audioTracks={recordedAudioTracks(lastSnap.video)}
                  shortcutPlatform={shortcutPlatform}
                />
              </div>
            ) : (
              <div className="ps-tray__last-copy">
                {/* Same cards as the toast and the Library: the shared
                    resolver adds the DPI ladder's Retina / scale tags. */}
                {lastSnapCopyCards.map((card) => {
                  return (
                    <CopyButton
                      key={`${lastSnap.id}:${card.preset}`}
                      preset={card.preset}
                      label={card.label}
                      dim={card.dim}
                      bytes={card.bytes}
                      tag={card.tag}
                      disabled={card.disabled}
                      onCopy={onCopyLastSnap}
                      shortcutPlatform={shortcutPlatform}
                      onCopyPath={(preset) => copyImagePresetPath(lastSnap.id, preset)}
                      onDrag={(preset) => startCaptureDrag(lastSnap.id, preset)}
                    />
                  );
                })}
              </div>
            )}
          </div>
        </>
      )}
      <div style={{ height: 8 }} />
    </div>
    </div>
  );
}
