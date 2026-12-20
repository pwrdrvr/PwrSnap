import { CameraChip } from "../camera/CameraChip";
import { MicrophoneChip } from "./MicrophoneChip";
// Region-selector renderer.
//
// State machine (post-feedback redesign):
//
//   snap (default, live):
//     The cursor walks the screen; the rect locks to whichever
//     window the cursor is over (snap target = window). When the
//     cursor is over background, the rect locks to the entire
//     display (snap target = display). The user does nothing — it
//     just tracks. ↵ commits. esc cancels.
//
//   pending:
//     The user pressed mousedown but hasn't moved past the drag
//     threshold yet. The snap rect is held. We're undecided
//     between "click to confirm snap" and "drag to free-draw".
//
//   drawing:
//     The user moved past threshold while pending → free-form
//     region drag. Overrides the snap rect.
//
//   adjusting:
//     A rect has been committed (by drag-end, by ↵ from snap, or by
//     nudging a lone pick). Handles are live, drag-to-move works,
//     arrow keys nudge, ⇧+arrow nudges by 10px. ↵ submits to main;
//     esc steps back. mousedown outside the rect drops back to snap.
//
//   moving / resizing:
//     Sub-states of adjusting; mouse drives translation / edge drag.
//
// Orthogonal to all of the above is the PICK SET (`picks`): the
// windows a click has accumulated in `auto` and `window` mode.
// `togglePick` parks the interaction in `snap` while a set is live,
// because the frame is then the set's union and handles/nudge do not
// apply to it — so `interaction.kind` alone does NOT describe the
// selector, and anything reading it (Escape, the hint bar, a new
// gesture) must consult `picksRef` too.
//
// There are two commit routes, not one: a pick set submits straight
// from `snap`, and everything else lands in `adjusting` first so the
// user can refine before it goes through.
//
// Coords reported to main are in window-local px (= display-local;
// the selector window covers the whole display). Main converts to
// global virtual coords + display id before screencapture.
//
// MULTI-DISPLAY. On a machine with more than one display every display
// gets its own selector for a still (`multiDisplay` in the mode signal).
// Each renderer keeps its own pick set exactly as above and reports it
// to main on every change; main sends each renderer the PEER picks —
// those made on the other displays — which it draws (`peerPicks`) and
// folds into ↵ (`mergePeers`). A click on bare desktop picks the whole
// display, so two (or N) full screens are just two (or N) picks.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  acceleratorToDisplayKeys,
  BURST_OPTIONS_DEFAULT,
  MAX_SELECTOR_EXTENTS,
  SELECTOR_HUD_STYLE_DEFAULT
} from "@pwrsnap/shared";
import type {
  BurstOptions,
  QuickCaptureAction,
  RecordingCapabilities,
  RecordingDevicePreference,
  SelectorChooserState,
  SelectorHudStyle,
  SelectorTerminalAction
} from "@pwrsnap/shared";
import type {
  SelectorChooserGrant,
  SelectorPeerPicks,
  SelectorRawSnapshotDescriptor,
  WindowSnapEntry
} from "../../preload-types";
import { rendererShortcutPlatform } from "../../lib/shortcut-platform";
import { dispatch } from "../../lib/pwrsnap";
import { dismissForwardedEscape } from "../../lib/useDismissable";
import {
  ALL_HANDLES,
  applyResize,
  clampRectToViewport,
  exceedsDragThreshold,
  intersectRectWithViewport,
  isPointInsideRect,
  occludedFrame,
  rectFromTwoPoints,
  rectIsMeaningful,
  UNOCCLUDED_FRAME,
  type HandleId,
  type OccludedFrame,
  type Point,
  type Rect
} from "./region-math";
import { containsWindowPoint, windowHitTest } from "./window-hit-test";
import { CursorChip, SourceChip } from "../shared/SourceChip";
import { burstPlanSummary, burstSettingsPatch, stepBurstOptions } from "../burst/burst-options";
import { BurstModeButton } from "./BurstModeButton";
import { BurstHint, CommitLabel, ModeCaption } from "./burst-hud";
import { useHudPin } from "./hud-pin";
import {
  microphoneChipState,
  microphoneChipWhy
} from "../shared/source-chip-state";
import { savedMicrophonePresence, useMicrophoneMonitor } from "../shared/useMicrophoneMonitor";
import { mediaOpensSettled } from "../shared/media-opens";

const HASH_PARAM_DISPLAY_ID = "displayId";
const NUDGE_PX = 1;
const NUDGE_PX_SHIFT = 10;

type SelectorPresentationRequest = {
  invocationId: string;
  generation: number;
  screenUrl: string;
};

type SelectorPresentationRaf = {
  first: number | null;
  second: number | null;
  timers: ReturnType<typeof setTimeout>[];
  generation: number;
};
// Escape de-dupe window. A single physical Esc can be delivered twice
// near-simultaneously — once via the focused renderer keydown and once
// via the forwarded globalShortcut IPC. handleEscape() ignores a second
// Escape within this window so one press can't both step back AND
// cancel. Comfortably longer than the IPC hop, far shorter than a
// deliberate second press. NOT re-armed on mousemove (a
// stray cursor move must not be able to defeat the de-dupe).
const ESCAPE_DEDUPE_MS = 50;

/** Pick id for "this whole display" in a multi-display session. Native
 *  window ids are never negative; main keys it by display. */
const DISPLAY_PICK_ID = -1;

function displayPickEntry(): WindowSnapEntry {
  const r = displaySnapRect();
  return {
    windowId: DISPLAY_PICK_ID,
    pid: 0,
    bundleId: null,
    appName: "Display",
    title: null,
    ownedByUs: false,
    // Behind every window, so a picked window in front clips its frame.
    zIndex: Number.MAX_SAFE_INTEGER,
    rect: r,
    rawRect: r
  };
}

/** A pick entry for a window or display picked on ANOTHER display. */
function peerEntry(id: number, rect: Rect): WindowSnapEntry {
  return {
    windowId: id,
    pid: 0,
    bundleId: null,
    appName: null,
    title: null,
    ownedByUs: false,
    zIndex: Number.MAX_SAFE_INTEGER,
    rect,
    rawRect: rect
  };
}

type SnapTarget =
  | { kind: "window"; entry: WindowSnapEntry }
  | { kind: "display" };

type SelectorMode = "auto" | "region" | "window";

/** Output shape for a multi-window pick. See the `outputMode` state.
 *  `set` ("Separate") saves one capture per pick instead of one image. */
type OutputMode = "windows" | "rectangle" | "set";

/** `T` steps through the shapes in the order the HUD shows them. */
const NEXT_OUTPUT_MODE: Record<OutputMode, OutputMode> = {
  windows: "rectangle",
  rectangle: "set",
  set: "windows"
};

/** The hint bar's label for `T`: what the NEXT press switches to. */
const NEXT_OUTPUT_MODE_HINT: Record<OutputMode, string> = {
  windows: "keep whole box",
  rectangle: "separate images",
  set: "one image"
};

type Interaction =
  | { kind: "snap" } // live-snap; rect tracks cursor
  | {
      kind: "pending";
      startX: number;
      startY: number;
      // Snap target captured at mousedown — preserved if mouseup
      // happens before the drag threshold (so the click commits
      // exactly the snap that was visible when the user clicked).
      snapAtPress: SnapTarget | null;
    }
  | { kind: "drawing"; startX: number; startY: number }
  | { kind: "adjusting" } // rect committed; handles + nudge live
  | { kind: "moving"; startMouse: Point; startRect: Rect }
  | { kind: "resizing"; handle: HandleId; startMouse: Point; startRect: Rect };

function parseHashParam(name: string): string | null {
  const hash = window.location.hash.replace(/^#/, "");
  const params = new URLSearchParams(hash);
  return params.get(name);
}

function viewport(): { width: number; height: number } {
  return { width: window.innerWidth, height: window.innerHeight };
}

function displaySnapRect(): Rect {
  const v = viewport();
  return { x: 0, y: 0, w: v.width, h: v.height };
}

/**
 * Union bounding box of a multi-window pick, in CSS px.
 *
 * `rawRect` (full window bounds), not `rect` (visible-region bbox), is
 * the right source: an extent is the rectangle the window occupies on
 * screen, and the capture keeps whatever is composited inside it. Using
 * the visible-region bbox would shrink the extent around an occluder
 * and cut off parts of the window the user can plainly see.
 */
function unionOfPicks(entries: readonly WindowSnapEntry[]): Rect | null {
  if (entries.length === 0) return null;
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const e of entries) {
    left = Math.min(left, e.rawRect.x);
    top = Math.min(top, e.rawRect.y);
    right = Math.max(right, e.rawRect.x + e.rawRect.w);
    bottom = Math.max(bottom, e.rawRect.y + e.rawRect.h);
  }
  return { x: left, y: top, w: right - left, h: bottom - top };
}

/**
 * Picked windows in front of `entry` (lower `zIndex`), as extents.
 *
 * Only PICKED windows clip a frame. Wherever one of them overlaps
 * `entry`, that area is already in the selection through the front
 * window, so the back window's edge running across it outlines nothing
 * — it just cuts through a window the user chose. An UNPICKED window on
 * top is different: it is inside `entry`'s extent and will be in the
 * capture, so the edge across it is telling the truth and stays.
 */
function picksInFrontOf(
  entry: WindowSnapEntry,
  picks: readonly WindowSnapEntry[]
): Rect[] {
  return picks
    .filter((p) => p.windowId !== entry.windowId && p.zIndex < entry.zIndex)
    .map((p) => p.rawRect);
}

/**
 * One window's outline + tint, clipped per `frame` (see
 * `occludedFrame`). The outline is a child so the clip never takes the
 * badge with it: a window whose top-left corner is covered moves its
 * badge to the first corner it still has.
 */
function WindowFrame({
  entry,
  frame,
  className,
  badgeClassName,
  badge,
  testId
}: {
  entry: WindowSnapEntry;
  frame: Readonly<OccludedFrame>;
  className: string;
  badgeClassName: string;
  badge: ReactNode;
  testId?: string;
}) {
  const { hidden, clipPath, badge: badgeAt } = frame;
  return (
    <div
      className={className}
      data-testid={testId}
      data-window-id={entry.windowId}
      data-occluded={hidden ? "full" : clipPath !== null ? "partial" : undefined}
      style={{
        left: entry.rawRect.x,
        top: entry.rawRect.y,
        width: entry.rawRect.w,
        height: entry.rawRect.h
      }}
    >
      {!hidden && (
        <div
          className="region-pick__frame"
          style={clipPath === null ? undefined : { clipPath }}
        />
      )}
      <span
        className={badgeClassName}
        style={
          badgeAt.x === 0 && badgeAt.y === 0
            ? undefined
            : { transform: `translate(${badgeAt.x}px, ${badgeAt.y}px)` }
        }
      >
        {badge}
      </span>
    </div>
  );
}

export function RegionSelector() {
  const shiftKey =
    acceleratorToDisplayKeys("Shift", rendererShortcutPlatform())[0] ?? "Shift";
  const displayIdParam = parseHashParam(HASH_PARAM_DISPLAY_ID);
  const displayId = displayIdParam !== null ? Number.parseInt(displayIdParam, 10) : 0;

  // Initialize with display-snap so the user sees a frame around the
  // whole display the moment the selector opens, before main has
  // even pushed the window list.
  const [rect, setRect] = useState<Rect>(displaySnapRect);
  const [snapTarget, setSnapTarget] = useState<SnapTarget>({ kind: "display" });
  const [interaction, setInteraction] = useState<Interaction>({ kind: "snap" });
  const [spaceHeld, setSpaceHeld] = useState(false);
  // Selector mode. Set by main via `region-selector:mode` IPC right
  // before show(). Defaults to 'auto' for backwards-compat with any
  // call site that hasn't migrated yet (e.g. ⌘⇧P pre-mode-aware).
  //   - 'auto'   — click picks windows (repeatable), drag free-draws a
  //                region, ⇧ → full-window; ↵ commits
  //   - 'region' — pure rect drag; snap candidates are suppressed; ⇧
  //                does nothing; multi-select is off
  //   - 'window' — pure window picker; same click-to-pick model as
  //                'auto' but drag-to-region is suppressed and every
  //                pick is full-window
  const [mode, setMode] = useState<SelectorMode>("auto");
  // SnagIt-style frozen-screen background. Main captures the screen
  // before show() and ships a `pwrsnap-screen://r/<id>` URL via the
  // mode signal. Windows prefers a mapped RGBA canvas; other platforms and
  // failures render the URL as a full-window <img>, both behind the dim
  // mask + rect overlay; the user is interacting with the snapshot,
  // not the live screen. Apps starting / stopping during selection
  // can no longer change what's under the cursor.
  const [screenUrl, setScreenUrl] = useState<string | null>(null);
  const resultScreenUrlRef = useRef<string | null>(null);
  // Liveness. Main pings every visible selector and cancels the session
  // when one stops answering, so a selector whose tree failed to mount,
  // wedged or lost its listeners cannot keep a full-screen, click-eating
  // window up. The answer names the snapshot this tree has COMMITTED (not
  // the one the IPC callback last saw) and is sent only while the root is
  // in the document, so answering proves the selector is actually drawn.
  const rootRef = useRef<HTMLDivElement | null>(null);
  const renderedScreenUrlRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    renderedScreenUrlRef.current = screenUrl;
  }, [screenUrl]);
  useEffect(() => {
    const unsubscribe = window.pwrsnapApi?.onSelectorLivenessPing(({ token }) => {
      const rendered = renderedScreenUrlRef.current;
      if (rendered === null || rootRef.current?.isConnected !== true) return;
      window.pwrsnapApi?.answerSelectorLiveness({ token, screenUrl: rendered });
    });
    return () => unsubscribe?.();
  }, []);
  const [rawSnapshot, setRawSnapshot] =
    useState<SelectorRawSnapshotDescriptor | null>(null);
  const [rawSnapshotFallback, setRawSnapshotFallback] = useState(false);
  // Visual intent: 'video' swaps the rect badge + hint copy so the
  // user knows commit starts a recording, not a snap. Defaults to
  // 'snap' for backwards-compat with every call site that doesn't
  // set the flag (Quick Capture, Region, Window, Timed).
  const [intent, setIntent] = useState<"snap" | "video">("snap");
  // Video-only: whether the recording bakes in the mouse cursor.
  // Seeded from `settings.recording.videoCaptureCursor` via the mode
  // signal on every show (so a prior capture's flip never leaks through
  // the pre-warmed window), flipped with the `C` key, and shipped on the
  // commit payload for the hotkey path to pass to `recording:start`.
  const [captureCursor, setCaptureCursor] = useState(true);
  // Burst-only: the rate and limit the take will run at. Seeded per show
  // from `settings.recording.burstFps` / `.burstLimitSeconds` via the mode
  // signal, stepped with `F` / `L` or set in the Burst card, written back to
  // settings so the last choice sticks, and shipped on the commit payload.
  const [burstOptions, setBurstOptions] = useState<BurstOptions>(BURST_OPTIONS_DEFAULT);
  // Video-only: which audio sources this take records. Seeded per show
  // from `settings.recording.includeMicrophone` / `.includeSystemAudio`
  // via the mode signal, flipped with `M` / `A`, and shipped on the
  // commit payload as `sources`.
  //
  // `null` means this show was never given a seed — main omits it when
  // a settings read failed, and every caller that cannot reach a
  // recording omits it too. The chips are hidden in that case and the
  // commit payload carries no `sources`, so the recording entry point
  // falls back to the persisted defaults exactly as it did before the
  // chips existed.
  //
  // Settings SEED this. The chip DECIDES it. The chip does not write
  // back: a take the user recorded silent must not silently disarm the
  // microphone for every future take.
  const [cameraOffered, setCameraOffered] = useState(false);
  const cameraOfferedRef = useRef(false);
  // The camera chip's arm state. Off on every show: a camera light that
  // comes on just because the selector opened is not acceptable.
  const [cameraOn, setCameraOn] = useState(false);
  const [cameraSession, setCameraSession] = useState(0);
  const [audioOffered, setAudioOffered] = useState(false);
  const audioOfferedRef = useRef(false);
  const [cameraReady, setCameraReady] = useState(true);
  const cameraReadyRef = useRef(true);
  const [sources, setSources] = useState<RecordingCapabilities | null>(null);
  // The saved microphone and camera, seeded per show from
  // `settings.recording.microphoneDevice` / `.cameraDevice`. Unlike the
  // on/off seeds above, a pick here IS written back: "which microphone" is
  // a property of the desk, not of one take, and asking it again on every
  // recording is the friction the picker exists to remove. Turning a source
  // on or off still never writes.
  const [micPreference, setMicPreference] = useState<RecordingDevicePreference | null>(null);
  const [cameraPreference, setCameraPreference] = useState<RecordingDevicePreference | null>(null);
  // The microphone name the commit hands the recorder, or null for the
  // system default. A ref for the same reason as `sourcesRef`: `commit()`
  // is captured once at mount.
  const micDeviceRef = useRef<string | null>(null);
  // Whether that name came from a device that is open (and so is known to
  // be attached), and the saved pick it came from otherwise. Refs for the
  // same reason: Record reads them from `commit()`.
  const micOpenRef = useRef(false);
  const micPreferenceRef = useRef<RecordingDevicePreference | null>(null);
  // The check at Record (see `commit`). The generation is bumped by every
  // reset, so a check that resolves after the selector moved on is dropped.
  const micCheckGenRef = useRef(0);
  const micCheckInFlightRef = useRef(false);
  // Bumped to open the microphone picker from outside it: the check at
  // Record found the saved microphone gone.
  const [micPickerRequest, setMicPickerRequest] = useState(0);
  // The action ↵ commits in a chooser show: Snap or Record. One terminal
  // mode per show, flipped by the HUD's mode control or by R / S, and
  // re-seeded from the policy on every show (`record` starts on Record).
  //
  // The sources, the cursor bake and their keys exist only in Record
  // mode. That is also what keeps the microphone closed: opening it
  // lights the macOS orange indicator and, on first use, fires a TCC
  // prompt, and neither is acceptable for someone about to take a
  // silent screenshot. Choosing Record is the explicit act that earns it.
  const [terminal, setTerminal] = useState<SelectorTerminalAction>("snap");
  // Snap-vs-Record policy for THIS show, from
  // `settings.recording.quickCaptureAction` via the mode signal.
  //   - "ask"    — offer both, starting on Snap: R switches to Record.
  //   - "snap"   — no Record affordance at all, R unbound. What the
  //                selector did before the chooser existed.
  //   - "record" — offer both, starting on Record: S switches to Snap.
  // Ignored entirely when `intent === "video"`: the dedicated Video
  // Capture entry point already knows what it is doing.
  //
  // Defaults to "snap", NOT "ask". This is what a show whose mode signal
  // omitted the policy gets, and `pickRegion` documents an omitted
  // option as leaving the selector exactly as it was before the chooser
  // existed. Defaulting to "ask" made that comment a lie and put a live
  // `R` in front of a caller that never opted in.
  const [quickAction, setQuickAction] = useState<QuickCaptureAction>("snap");
  // Whether this show offers Burst — a 10-per-second run of stills the
  // user picks from afterwards. Rides the chooser exactly like Record
  // (same policy gate, same one-rectangle rule) and additionally needs a
  // backend that can take one; main says so per show.
  const [burstOffered, setBurstOffered] = useState(false);
  // Which bar draws the controls (`settings.recording.selectorHud`).
  const [hudStyle, setHudStyle] = useState<SelectorHudStyle>(SELECTOR_HUD_STYLE_DEFAULT);
  // ⇧ in snap mode opts into full-window capture: the rect expands
  // from the visible-region bounding box (`entry.rect`) to the
  // window's full bounds (`entry.rawRect`), and the commit payload
  // carries fullWindow:true so main routes to `screencapture -l`.
  // Default (no ⇧) is rect capture — what's literally on screen
  // including any overlapping content.
  const [shiftHeld, setShiftHeld] = useState(false);
  // Multi-window pick. Ordered by the order the user clicked, so the
  // badges and the HUD chips stay stable while they add and remove.
  // Empty array = the classic single-target flow, byte-for-byte
  // unchanged; every multi-select branch below is gated on length > 0.
  //
  // A pick is an EXTENT — the window's bounds on the frozen screen —
  // not a request for that window's own backing buffer. Whatever was
  // composited on top of it at freeze time is inside the extent and
  // will be in the capture. That is the whole model; see
  // `cropScreenSnapshotExtents` in capture-handlers.ts.
  const [picks, setPicks] = useState<readonly WindowSnapEntry[]>([]);
  // Multi-display session: whether this show has a selector on every
  // display, and the picks made on the OTHER displays (CSS px, this
  // window's coordinates), plus the whole session's union box.
  const [multiDisplay, setMultiDisplay] = useState(false);
  // Multi-display: whether THIS display's selector holds the Snap / Burst /
  // Record chooser. One display holds it at a time (its microphone meter
  // and camera preview must not open on every monitor), and it follows the
  // display the user works on: main revokes it here and grants it there
  // with `region-selector:chooser`, never with the per-show mode signal,
  // which would reset the picks. A lone selector always holds it.
  const [chooserHeld, setChooserHeld] = useState(true);
  // Bumped by every revoke, so the release answer below runs once per
  // revoke even when nothing else about the render changed.
  const [chooserRevoke, setChooserRevoke] = useState(0);
  const [peerPicks, setPeerPicks] = useState<readonly WindowSnapEntry[]>([]);
  const [sessionUnion, setSessionUnion] = useState<Rect | null>(null);
  // What to keep inside the union box of `picks`:
  //   'windows'   — only the extents; everything between them goes
  //                 transparent. The default, and the reason the HUD
  //                 exists.
  //   'rectangle' — the whole box, opaque. What a rect capture has
  //                 always produced.
  const [outputMode, setOutputMode] = useState<OutputMode>("windows");
  // The keyboard legend, folded behind a "?" until asked for. It was a
  // full-width line above the HUD on every show, mostly restating keys
  // the HUD's own buttons already name. Not reset per show: someone who
  // opened it wants it on the next capture too. It is NOT persisted
  // across launches; that would be a setting.
  const [hintOpen, setHintOpen] = useState(false);

  // Refs mirror state so global event handlers (registered once on
  // mount) read the freshest values without closure-capture stale-data.
  const rectRef = useRef<Rect>(rect);
  const interactionRef = useRef<Interaction>(interaction);
  const spaceRef = useRef(false);
  const snapTargetRef = useRef<SnapTarget>(snapTarget);
  const hitTestRef = useRef<ReturnType<typeof windowHitTest> | null>(null);
  // Coord-space scale: how many CSS pixels equal one display-logical
  // pixel. On macOS "scaled" display modes (fractional
  // devicePixelRatio, e.g. 2.629), `window.innerWidth` is NOT equal
  // to `display.bounds.width` even though both are nominally "DIP".
  // Main ships rects in display logical px; we render in CSS px;
  // this scale bridges them. Default 1 until the first snapshot
  // arrives with displayBounds.
  const cssToLogicalRef = useRef(1);
  // Last-known cursor position. Updated on every mousemove so
  // keyboard handlers (Tab cycle in particular) know where to
  // hit-test from.
  const lastMouseRef = useRef<{ x: number; y: number } | null>(null);
  const shiftRef = useRef(false);
  const picksRef = useRef<readonly WindowSnapEntry[]>([]);
  const multiDisplayRef = useRef(false);
  const chooserHeldRef = useRef(true);
  // The screen a revoke named, until the release answer for it is sent.
  const chooserReleaseRef = useRef<string | null>(null);
  const lastFocusRequestRef = useRef(-Infinity);
  const peerPicksRef = useRef<readonly WindowSnapEntry[]>([]);
  // The window under the current mousedown, if that press could still
  // turn out to be a pick. Set on mousedown, cleared the moment the
  // gesture becomes a drag, consumed on mouseup. This ref is the whole
  // reason a plain click can pick a window without costing the region
  // drag: on press we do not yet know which the user meant, so we
  // commit to neither until the button comes back up.
  const pendingPickRef = useRef<WindowSnapEntry | null>(null);
  // Latched by the first `submitRegion` of a show, cleared by the next
  // mode signal. Main arms BOTH Escape and Return as global shortcuts
  // and forwards them, so a single physical ↵ can arrive twice — once
  // as a renderer keydown, once over IPC. Escape already carries
  // `ESCAPE_DEDUPE_MS` for exactly this; commit carried nothing, and
  // the second delivery ran against the state the first one had
  // already reset, so it submitted the whole display. Only main's
  // `pendingResolver === null` check stood between a duplicate
  // keystroke and a full-screen capture.
  const submittedRef = useRef(false);
  const outputModeRef = useRef<OutputMode>("windows");
  const modeRef = useRef<SelectorMode>("auto");
  const intentRef = useRef<"snap" | "video">("snap");
  const captureCursorRef = useRef(true);
  const burstOptionsRef = useRef<BurstOptions>(BURST_OPTIONS_DEFAULT);
  const sourcesRef = useRef<RecordingCapabilities | null>(null);
  const quickActionRef = useRef<QuickCaptureAction>("snap");
  const terminalRef = useRef<SelectorTerminalAction>("snap");
  const burstOfferedRef = useRef(false);
  /** Whether the HUD — and so the source chips — is on screen this render. */
  const hudShownRef = useRef(false);
  // Cursor-tracking crosshair guide-lines (auto/region modes). Rendered
  // once and repositioned by direct DOM writes from `onMouseMove` /
  // the window-list cursor — never via React state, so they impose no
  // re-render cost in `adjusting` (where onMouseMove early-returns).
  // Visibility is gated entirely in CSS off body[data-interaction] +
  // body[data-mode]; see region.css.
  const hLineRef = useRef<HTMLDivElement | null>(null);
  const vLineRef = useRef<HTMLDivElement | null>(null);
  const hudRef = useRef<HTMLDivElement | null>(null);
  // Guards handleEscape against a double-delivered single Esc press
  // (focused-renderer keydown + forwarded globalShortcut IPC). Armed on
  // the first Escape, expires after ESCAPE_DEDUPE_MS — long enough
  // to swallow the near-simultaneous duplicate, far shorter than any
  // deliberate second press. Compare the monotonic clock at delivery:
  // forwarded IPC can run ahead of an overdue renderer timer.
  const lastEscapeRef = useRef(Number.NEGATIVE_INFINITY);
  // True while an interior mousedown is staging a discard of the
  // committed pick. The branch leaves rect + snapTarget untouched, so a
  // click-without-drag "keep" just stays put (no re-derivation); a drag
  // past threshold redraws. The flag only tells the mouseup which case
  // it is — there is nothing to restore.
  const discardingRef = useRef(false);
  const decodedScreenUrlRef = useRef<string | null>(null);
  const snapshotCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const snapshotLoadStartedAtRef = useRef(0);
  const presentationRequestRef = useRef<SelectorPresentationRequest | null>(null);
  const presentationReceivedAtRef = useRef(0);
  const presentationRafRef = useRef<SelectorPresentationRaf | null>(null);
  const tryStartPresentationAckRef = useRef<(request: SelectorPresentationRequest) => void>(
    () => undefined
  );

  // Write the guide-line positions directly. `x` drives the vertical
  // line's left; `y` drives the horizontal line's top. Reads only the
  // (stable) ref objects, so it's safe to call from the once-registered
  // global handlers without stale-closure risk.
  function positionCrosshair(x: number, y: number): void {
    const hl = hLineRef.current;
    const vl = vLineRef.current;
    if (hl !== null) hl.style.top = `${y}px`;
    if (vl !== null) vl.style.left = `${x}px`;
  }

  useLayoutEffect(() => {
    document.title = "PwrSnap Region Selector";
    // Seed the crosshair at viewport center until the first cursor
    // signal (mousemove or window-list snapshot) arrives, so it never
    // paints at a stray 0,0 corner.
    positionCrosshair(window.innerWidth / 2, window.innerHeight / 2);
    // positionCrosshair only reads stable refs; safe to omit from deps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Windows fast path: ask the narrow preload bridge for one validated RGBA
  // copy, then upload it directly to the canvas. Any read/header/canvas
  // failure switches to the existing protocol <img>; main lazily encodes that
  // PNG from this exact retained generation, so paint and crop never diverge.
  useLayoutEffect(() => {
    if (screenUrl === null || rawSnapshot === null || rawSnapshotFallback) return;
    const canvas = snapshotCanvasRef.current;
    const api = window.pwrsnapApi;
    if (canvas === null || api === undefined || typeof api.readSelectorSnapshot !== "function") {
      setRawSnapshotFallback(true);
      return;
    }
    let cancelled = false;
    const startedAt = performance.now();
    void api
      .readSelectorSnapshot(rawSnapshot.id)
      .then((result) => {
        if (cancelled) return;
        const readFinishedAt = performance.now();
        if (
          !result.ok ||
          result.header.version !== rawSnapshot.version ||
          result.header.width !== rawSnapshot.width ||
          result.header.height !== rawSnapshot.height ||
          result.header.stride !== rawSnapshot.stride ||
          result.header.pixelFormat !== rawSnapshot.pixelFormat ||
          result.header.byteLength !== rawSnapshot.byteLength ||
          result.data.byteLength !== rawSnapshot.byteLength
        ) {
          throw new Error("mapped selector snapshot did not match its descriptor");
        }
        canvas.width = rawSnapshot.width;
        canvas.height = rawSnapshot.height;
        const context = canvas.getContext("2d", { alpha: false });
        if (context === null) throw new Error("selector canvas context unavailable");
        const rgba =
          result.data instanceof Uint8ClampedArray
            ? result.data
            : new Uint8ClampedArray(
                result.data.buffer as ArrayBuffer,
                result.data.byteOffset,
                result.data.byteLength
              );
        context.putImageData(
          new ImageData(rgba, rawSnapshot.width, rawSnapshot.height),
          0,
          0
        );
        decodedScreenUrlRef.current = screenUrl;
        const canvasFinishedAt = performance.now();
        api.notifySelectorSnapshotPainted({
          screenUrl,
          transport: "raw-rgba",
          decodeMs: canvasFinishedAt - startedAt,
          readRoundTripMs: readFinishedAt - startedAt,
          canvasUploadMs: canvasFinishedAt - readFinishedAt,
          mainToRendererBytes: result.data.byteLength,
          canvasUploadBytes: result.data.byteLength
        });
        const request = presentationRequestRef.current;
        if (request?.screenUrl === screenUrl) {
          tryStartPresentationAckRef.current(request);
        }
      })
      .catch(() => {
        if (!cancelled) setRawSnapshotFallback(true);
      });
    return () => {
      cancelled = true;
    };
  }, [rawSnapshot, rawSnapshotFallback, screenUrl]);

  // Diagnostic-only visibility proof. Main sends the request strictly after
  // BrowserWindow show/focus/moveTop. Two renderer frame barriers ensure a
  // paint opportunity has passed before we acknowledge. A newer generation
  // cancels older callbacks so a reused pre-warmed renderer cannot emit a
  // stale acknowledgement for a superseded invocation.
  useLayoutEffect(() => {
    const cancelPending = (): void => {
      const pending = presentationRafRef.current;
      if (pending === null) return;
      if (pending.first !== null) cancelAnimationFrame(pending.first);
      if (pending.second !== null) cancelAnimationFrame(pending.second);
      pending.timers.forEach(clearTimeout);
      presentationRafRef.current = null;
    };
    tryStartPresentationAckRef.current = (request): void => {
      if (decodedScreenUrlRef.current !== request.screenUrl) return;
      if (presentationRequestRef.current?.generation !== request.generation) return;
      const framesStartedAt = performance.now();
      const receivedAt = presentationReceivedAtRef.current;
      const hiddenAtFrames = Number(document.hidden);
      let firstTimerWaitMs: number | undefined;
      let secondTimerWaitMs: number | undefined;
      const state: SelectorPresentationRaf = {
        first: null,
        second: null,
        timers: [],
        generation: request.generation
      };
      presentationRafRef.current = state;
      // One timer per frame, no polling. Fast timers with slow rAF suggest
      // frame scheduling, not a generally stalled renderer event loop.
      state.timers.push(setTimeout(() => {
        firstTimerWaitMs = performance.now() - framesStartedAt;
      }, 0));
      state.first = requestAnimationFrame(() => {
        if (
          presentationRafRef.current?.generation !== request.generation ||
          presentationRequestRef.current?.generation !== request.generation ||
          decodedScreenUrlRef.current !== request.screenUrl
        ) {
          return;
        }
        state.first = null;
        const firstFrameAt = performance.now();
        state.timers.push(setTimeout(() => {
          secondTimerWaitMs = performance.now() - firstFrameAt;
        }, 0));
        state.second = requestAnimationFrame(() => {
          if (
            presentationRafRef.current?.generation !== request.generation ||
            presentationRequestRef.current?.generation !== request.generation ||
            decodedScreenUrlRef.current !== request.screenUrl
          ) {
            return;
          }
          presentationRafRef.current = null;
          presentationRequestRef.current = null;
          const secondFrameAt = performance.now();
          state.timers.forEach(clearTimeout);
          window.pwrsnapApi?.notifySelectorPresented({
            ...request,
            snapshotWaitMs: framesStartedAt - receivedAt,
            firstFrameWaitMs: firstFrameAt - framesStartedAt,
            secondFrameWaitMs: secondFrameAt - firstFrameAt,
            rendererTotalMs: secondFrameAt - receivedAt,
            hiddenAtFrames,
            hiddenAtAck: Number(document.hidden),
            firstTimerFired: Number(firstTimerWaitMs !== undefined),
            secondTimerFired: Number(secondTimerWaitMs !== undefined),
            ...(firstTimerWaitMs === undefined ? {} : { firstTimerWaitMs }),
            ...(secondTimerWaitMs === undefined ? {} : { secondTimerWaitMs })
          });
        });
      });
    };
    const unsubscribe = window.pwrsnapApi?.onSelectorPresentationRequest(
      (request) => {
        cancelPending();
        presentationReceivedAtRef.current = performance.now();
        presentationRequestRef.current = request;
        tryStartPresentationAckRef.current(request);
      }
    );
    return () => {
      cancelPending();
      presentationRequestRef.current = null;
      tryStartPresentationAckRef.current = () => undefined;
      unsubscribe?.();
    };
  }, []);

  shiftRef.current = shiftHeld;
  rectRef.current = rect;
  interactionRef.current = interaction;
  spaceRef.current = spaceHeld;
  snapTargetRef.current = snapTarget;
  modeRef.current = mode;
  intentRef.current = intent;
  captureCursorRef.current = captureCursor;
  burstOptionsRef.current = burstOptions;
  sourcesRef.current = sources;
  audioOfferedRef.current = audioOffered;
  quickActionRef.current = quickAction;
  terminalRef.current = terminal;
  burstOfferedRef.current = burstOffered;
  picksRef.current = picks;
  outputModeRef.current = outputMode;
  multiDisplayRef.current = multiDisplay;
  chooserHeldRef.current = chooserHeld;
  peerPicksRef.current = peerPicks;

  // Render-scope mirrors of the chooser predicates. The ref-reading
  // versions above serve the once-registered global handlers; these
  // serve JSX, and reading state here is what makes the bar re-render
  // when a pick lands or the policy arrives.
  const recordOffered = intent !== "video" && quickAction !== "snap" && chooserHeld;
  const recordUsable = recordOffered && picks.length <= 1 && peerPicks.length === 0;
  const burstShown = recordOffered && burstOffered;
  const burstUsable = burstShown && picks.length <= 1 && peerPicks.length === 0;
  const primary: SelectorTerminalAction =
    terminal === "record" && recordUsable
      ? "record"
      : terminal === "burst" && burstUsable
        ? "burst"
        : "snap";
  // What ↵ actually PRODUCES, which is not the same question as which
  // action the chooser picked. In the dedicated video selector there is
  // no choice — `commit()` reads `intent` and ships the recording-only
  // fields whatever `action` says — so `primary` stays "snap" there and
  // `data-action` keeps reporting the wire shape, while the button has
  // to read "Record" or it lies about what the click does.
  const commitsRecording = intent === "video" || primary === "record";
  // Burst is a take too (it runs the recorder, so the cursor bake
  // applies), but it records no sound and no camera: the chips for those
  // stay away in Burst mode, and so do their keys.
  const commitsBurst = intent !== "video" && primary === "burst";
  // Recording controls — the cursor bake and the source chips — belong
  // exactly where ↵ makes a recording: the dedicated video selector, and
  // a chooser show in Record mode. In Snap mode there is nothing for them
  // to configure, so they are not drawn and their keys are not bound.
  const recordingControls = commitsRecording || commitsBurst;
  // The chips additionally need main's per-show seed; without one there
  // is no answer to render and none to commit.
  const sourcesOffered = commitsRecording && sources !== null;
  // The microphone opens with the chips: Record mode is the explicit act
  // that earns the stream (see `terminal`), and `resetToSnap` leaving it
  // is what closes it again on a pre-warmed window.
  const sourcesArmed = sourcesOffered;
  const mic = useMicrophoneMonitor({
    enabled: sourcesArmed && sources?.microphone === true,
    preference: micPreference
  });
  // Which microphone the recorder is asked for. Opened: the device the
  // meter is on, unless that is the default (no pick, or a saved pick that
  // is not attached — the picker says so). Not opened (a Quick Capture that
  // only offers Record, or an open that failed): the saved pick, which the
  // chip is showing, and which the recorder refuses the take over rather
  // than record a different microphone in its place.
  micDeviceRef.current =
    sourcesArmed && mic.activeLabel !== null
      ? mic.followsDefault
        ? null
        : mic.activeLabel
      : micPreference !== null && micPreference.label !== ""
        ? micPreference.label
        : null;
  micOpenRef.current = sourcesArmed && mic.activeLabel !== null;
  micPreferenceRef.current = micPreference;
  const soundSettingsOffered =
    window.pwrsnapApi?.platform === "darwin" || window.pwrsnapApi?.platform === "win32";
  const micState = microphoneChipState({
    on: sources?.microphone === true,
    armed: sourcesArmed,
    permission: mic.permission,
    fault: mic.fault,
    silent: mic.silent
  });
  const micWhy = microphoneChipWhy(micState, mic.error);
  // The chooser needs its own bar once a selection is LATCHED — a pick
  // set, or a committed rect the user can let go of. In live snap the
  // frame follows the cursor, so a mouse affordance is incoherent
  // (reaching for it moves the selection); the keys are advertised in
  // the hint bar instead and work from the first frame.
  // `adjusting` is only ONE of the latched states — a mousedown on a
  // handle goes to `resizing` and a border-band press to `moving`.
  // Keying off adjusting alone unmounted the whole bar for the duration
  // of every drag and, because `data-chooser-bar` flips with it, made
  // the hint bar jump 82px down and back on every nudge. The pick-set
  // HUD never did that (it holds on `picks.length > 0`), so the two
  // shapes of the same bar behaved differently.
  const latched =
    interaction.kind === "adjusting" ||
    interaction.kind === "moving" ||
    interaction.kind === "resizing";
  const chooserBar = recordOffered && (picks.length > 0 || peerPicks.length > 0 || latched);
  // The dedicated video selector gets a HUD from the first frame. It
  // has no chooser to latch and no pick set to hold one open, but it
  // does carry recording controls — the cursor bake and the source
  // chips — and those have to be visible and reachable BEFORE the click
  // that starts the take. Until the chips existed this selector had a
  // hint bar and nothing else, which is why the audio question was only
  // ever answerable in Settings.
  //
  // The snap path keeps its old rule: no bar during live snap, where
  // reaching for one moves the selection out from under the cursor.
  //
  // Record mode is the same: its sources have to be reachable before ↵,
  // so choosing Record raises the HUD even in live snap.
  const sourceBar = commitsRecording || commitsBurst;
  const showHud = picks.length > 0 || peerPicks.length > 0 || chooserBar || sourceBar;
  // The rocker and commit stay put while the HUD changes width (hud-pin.ts).
  useHudPin(hudRef, `${showHud}:${hudStyle}`);
  // Synced here rather than with the refs above because `showHud` is not
  // known until this point — and before the return, so the hint legend's
  // own `sourceKeysBound()` calls see this render's value.
  // `sourceKeysBound()` reads it so `M` / `A` can never be live, or be
  // advertised, under chips that are not rendered.
  hudShownRef.current = showHud;

  // Surface state to CSS for cursor switching + snap visualization.
  useLayoutEffect(() => {
    document.body.dataset.interaction = interaction.kind;
    document.body.dataset.spaceHeld = spaceHeld ? "true" : "false";
    document.body.dataset.snap =
      interaction.kind === "snap" || interaction.kind === "pending"
        ? snapTarget.kind
        : "off";
    document.body.dataset.fullWindow =
      (shiftHeld || mode === "window") && snapTarget.kind === "window"
        ? "true"
        : "false";
    document.body.dataset.mode = mode;
    // Used by E2E to assert the pick set without reaching into React
    // state.
    // One attribute, not two: `has-picks` was exactly
    // `pick-count !== "0"`, and two encodings of one fact can disagree.
    document.body.dataset.pickCount = String(picks.length);
    // Multi-display: picks made on the other displays.
    document.body.dataset.peerPickCount = String(peerPicks.length);
    document.body.dataset.multiDisplay = multiDisplay ? "true" : "false";
    // Multi-display E2E signal: this display's selector holds the chooser.
    document.body.dataset.chooserHeld = chooserHeld ? "true" : "false";
    document.body.dataset.outputMode = outputMode;
    // The E2E signal for "the chooser is live in this show". The HUD can
    // be on screen without a pick set, so pick-count alone cannot stand
    // in for it.
    document.body.dataset.chooserBar = chooserBar ? "true" : "false";
    // "The video selector's recording bar is up" — distinct from the
    // chooser, which this selector never offers. Both are E2E signals
    // now: `.region-controls` stacks the HUD and the legend, so neither
    // attribute is a style input any more.
    document.body.dataset.sourceBar = sourceBar ? "true" : "false";
    document.body.dataset.quickAction = quickAction;
  }, [
    interaction.kind,
    spaceHeld,
    snapTarget,
    shiftHeld,
    mode,
    picks,
    peerPicks,
    multiDisplay,
    chooserHeld,
    outputMode,
    chooserBar,
    sourceBar,
    quickAction
  ]);

  // Subscribe to per-show mode signal from main. The selector windows
  // are pre-warmed once at boot so we can't pass mode in the URL hash;
  // main sends it via IPC right before show(), and we apply
  // synchronously so the first paint already reflects the right mode.
  // useLayoutEffect (not useEffect) so the listener attaches before
  // React yields to the browser — same reason as the window-list
  // snapshot subscription above.
  useLayoutEffect(() => {
    const unsub = window.pwrsnapApi?.onSelectorMode((payload) => {
      // The companion can disappear between shows. A reused overlay
      // must never hit-test an old window while the next list is pending.
      if (payload.screenUrl !== resultScreenUrlRef.current) {
        hitTestRef.current = null;
        lastMouseRef.current = null;
        cssToLogicalRef.current = 1;
        delete document.body.dataset.windowListCount;
      }
      resultScreenUrlRef.current = payload.screenUrl ?? null;
      modeRef.current = payload.mode;
      setMode(payload.mode);
      if (decodedScreenUrlRef.current !== payload.screenUrl) {
        decodedScreenUrlRef.current = null;
      }
      snapshotLoadStartedAtRef.current = performance.now();
      setScreenUrl(payload.screenUrl ?? null);
      setRawSnapshot(payload.snapshot ?? null);
      setRawSnapshotFallback(false);
      // Written to the ref synchronously for the same reason `sourcesRef`
      // is below: `commit()` is captured once at mount by the global
      // keydown listener and reads refs, so a `↵` arriving between this
      // callback and React's commit would otherwise use the PREVIOUS
      // show's values — the exact leak this per-show re-seed exists to
      // stop.
      const nextIntent = payload.intent ?? "snap";
      intentRef.current = nextIntent;
      setIntent(nextIntent);
      // Re-seed the cursor toggle from the persisted default each show
      // (defaults ON when unset) so a prior capture's choice can't bleed
      // into this one through the reused, pre-warmed selector window.
      const nextCursor = payload.cursor ?? true;
      captureCursorRef.current = nextCursor;
      setCaptureCursor(nextCursor);
      // The burst rate and limit, re-seeded for the same reason. Unlike the
      // cursor these are written back when changed, so the seed is the
      // last choice; re-reading it still keeps a write that failed from
      // leaving this window disagreeing with what main seeds next time.
      const nextBurst = payload.burst ?? BURST_OPTIONS_DEFAULT;
      burstOptionsRef.current = nextBurst;
      setBurstOptions(nextBurst);
      // Same per-show re-seed for the source chips, and for the same
      // reason: on a pre-warmed window a previous capture's flip would
      // otherwise decide what the next one records. Written to the ref
      // synchronously too — `commit()` is captured once at mount by the
      // global keydown listener and reads the ref, not the state.
      setCameraOffered(payload.cameraOffered === true);
      cameraOfferedRef.current = payload.cameraOffered === true;
      setCameraOn(false);
      setCameraSession(previous => previous + 1);
      cameraReadyRef.current = true; setCameraReady(true);
      audioOfferedRef.current = payload.sources !== undefined;
      setAudioOffered(payload.sources !== undefined);
      const nextSources = payload.sources ?? (payload.cameraOffered ? { microphone: false, systemAudio: false } : null);
      setMicPreference(payload.devices?.microphone ?? null);
      micPreferenceRef.current = payload.devices?.microphone ?? null;
      micCheckGenRef.current += 1;
      micCheckInFlightRef.current = false;
      setMicPickerRequest(0);
      setCameraPreference(payload.devices?.camera ?? null);
      sourcesRef.current = nextSources;
      setSources(nextSources);
      // Re-read the chooser policy on every show. Like `cursor`, this is
      // per-show state on a pre-warmed window: a selector opened under
      // "record" must not stay record-primary for the next capture after
      // the user changes the setting.
      // Ref written synchronously alongside the state, exactly like
      // `picksRef` / `submittedRef` below: the once-registered global
      // keydown handler reads the REF, so between this IPC callback and
      // React's commit it would otherwise still be arbitrating keys
      // under the previous show's policy.
      const nextBurstOffered = payload.burstOffered === true;
      burstOfferedRef.current = nextBurstOffered;
      setBurstOffered(nextBurstOffered);
      const nextQuickAction = payload.quickCaptureAction ?? "snap";
      quickActionRef.current = nextQuickAction;
      setQuickAction(nextQuickAction);
      // Every show starts in the mode the policy names: Record under
      // `record`, Snap otherwise. A pre-warmed window must not carry the
      // last show's R into the next capture.
      const nextTerminal: SelectorTerminalAction = nextQuickAction === "record" ? "record" : "snap";
      terminalRef.current = nextTerminal;
      setTerminal(nextTerminal);
      setHudStyle(payload.hudStyle ?? SELECTOR_HUD_STYLE_DEFAULT);
      // Drop the pick set on EVERY show. This handler is the only
      // per-show reset the renderer gets, and main can end a session
      // without one: `pickRegion` resolves an in-flight resolver with
      // `cancelled` and re-shows the same pre-warmed window. Without
      // this, a set built in an abandoned session survives into the
      // next capture — the HUD paints over a video picker, `commit()`
      // ships the old windows' extents, and in `region` mode (where
      // multi-select is off) the user cannot even click them away.
      picksRef.current = [];
      setPicks([]);
      outputModeRef.current = "windows";
      setOutputMode("windows");
      const nextMulti = payload.multiDisplay === true;
      multiDisplayRef.current = nextMulti;
      setMultiDisplay(nextMulti);
      // Whether this display starts with the chooser. A revoke whose answer
      // was never sent belonged to the previous show; main has moved on.
      const nextHeld = payload.chooserHeld !== false;
      chooserHeldRef.current = nextHeld;
      setChooserHeld(nextHeld);
      chooserReleaseRef.current = null;
      peerPicksRef.current = [];
      setPeerPicks([]);
      setSessionUnion(null);
      // An armed pick belongs to the session that pressed the button.
      // Clearing it here is what stops a press made under the previous
      // mode from landing as a pick under the new one — `region` mode
      // and video intent have no multi-select to land it in.
      pendingPickRef.current = null;
      // A new show is a new submission window.
      submittedRef.current = false;
      // Everything below is the rest of a per-show reset, and it has to
      // be here rather than only in `resetToSnap`: main can end a
      // session WITHOUT a renderer commit or cancel (`pickRegion`
      // resolves an in-flight resolver with `cancelled` and re-shows
      // the same pre-warmed window), and on Windows/Linux the panel is
      // never destroyed, so this handler is the only reset the renderer
      // gets. Leaving these behind meant:
      //   - `interaction` stayed `adjusting`, so the previous
      //     session's rect was still armed and ↵ shipped it (dropping
      //     the pick set was not enough — `togglePick` had already
      //     written the union into `rect`);
      //   - a still-held `pending` survived, and one bare mousemove
      //     then promoted it to `drawing` with no button down;
      //   - `shiftHeld` / `spaceHeld` latched, so the next show opened
      //     with full-window armed or the grab cursor up;
      //   - a staged discard kept the rect dimmed at 40%.
      // Main can forward a key before React renders this show. Reset
      // everything that commit() reads from the previous selection now.
      interactionRef.current = { kind: "snap" };
      setInteraction(interactionRef.current);
      shiftRef.current = false;
      setShiftHeld(false);
      spaceRef.current = false;
      setSpaceHeld(false);
      clearDiscardPending();
      // The rect + snap target are re-derived from the cursor on the
      // first mousemove or window-list snapshot, but until one arrives
      // the previous session's frame would still be showing (and
      // committable), so seed them from the display now. `region` mode
      // additionally has no window snapping at all.
      snapTargetRef.current = { kind: "display" };
      setSnapTarget(snapTargetRef.current);
      rectRef.current = displaySnapRect();
      setRect(rectRef.current);
    });
    return () => {
      unsub?.();
    };
  }, []);

  // Multi-display: main grants this display the chooser, or revokes it.
  // A grant carries what the user chose on the display that had it — the
  // mode, the cursor bake, the armed sources and devices, the burst rate
  // and limit — so moving to another monitor costs none of it. Picks, the
  // rect and the interaction are untouched: they belong to the display.
  // useLayoutEffect for the same reason as the subscriptions above.
  useLayoutEffect(() => {
    const unsubscribe = window.pwrsnapApi?.onSelectorChooser?.((payload: SelectorChooserGrant) => {
      if (!multiDisplayRef.current || payload.screenUrl !== resultScreenUrlRef.current) return;
      if (!payload.held) {
        chooserHeldRef.current = false;
        setChooserHeld(false);
        // A Record check still in flight belongs to the chooser this
        // display just gave up; its answer must not commit or open the
        // microphone picker here.
        micCheckGenRef.current += 1;
        micCheckInFlightRef.current = false;
        chooserReleaseRef.current = payload.screenUrl;
        setChooserRevoke((n) => n + 1);
        return;
      }
      chooserReleaseRef.current = null;
      const state = payload.state;
      if (state !== undefined) {
        // Refs first, for the once-registered key handler (see the mode
        // signal above).
        terminalRef.current = state.terminal;
        setTerminal(state.terminal);
        captureCursorRef.current = state.captureCursor;
        setCaptureCursor(state.captureCursor);
        burstOptionsRef.current = state.burst;
        setBurstOptions(state.burst);
        sourcesRef.current = state.sources;
        setSources(state.sources);
        setCameraOn(state.cameraOn);
        micPreferenceRef.current = state.microphoneDevice;
        setMicPreference(state.microphoneDevice);
        setCameraPreference(state.cameraDevice);
      }
      chooserHeldRef.current = true;
      setChooserHeld(true);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // The answer to a revoke. A passive effect, and that is the point: React
  // runs every passive cleanup of a commit before any passive setup, so by
  // the time this runs the microphone monitor's effect has stopped its
  // tracks and an unmounted camera chip has closed its stream. An open
  // still in flight is not closed yet, so the answer also waits for those
  // to settle (bounded: a permission prompt nobody answers). Main grants
  // the next display only on this answer, so two microphones are never
  // open at once.
  useEffect(() => {
    const screen = chooserReleaseRef.current;
    if (screen === null || chooserHeld) return;
    chooserReleaseRef.current = null;
    const state: SelectorChooserState = {
      terminal,
      captureCursor,
      sources,
      cameraOn,
      microphoneDevice: micPreference,
      cameraDevice: cameraPreference,
      burst: burstOptions
    };
    void mediaOpensSettled(1500).then(() =>
      window.pwrsnapApi?.reportSelectorChooserReleased?.({ screenUrl: screen, state })
    );
    // Runs per revoke; the choices are read as of that render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chooserHeld, chooserRevoke]);

  // Window-list snapshot from main. Empty until the helper resolves;
  // until then, snap defaults to display.
  //
  // useLayoutEffect (not useEffect) so the subscription is attached
  // BEFORE React yields to the browser. Otherwise the renderer can
  // receive the body[data-snap] attribute (set in our other
  // useLayoutEffect) before the IPC subscription is live, which
  // races: tests that observe the attribute and immediately push a
  // snapshot via webContents.send find no listener attached.
  //
  // We also stamp body[data-window-list-count] every time a snapshot
  // arrives — gives tests a deterministic "snapshot has landed in
  // the renderer" signal to wait on, rather than racing the IPC
  // delivery against a synthetic mouse move.
  useLayoutEffect(() => {
    const unsubscribe = window.pwrsnapApi?.onWindowListSnapshot((payload) => {
      // Compute the renderer-vs-main coord-space scale. On scaled-
      // mode Retina displays this is < 1 (e.g. 1460/1920 ≈ 0.76).
      // On standard 2× Retina or non-Retina it's 1.
      const scale =
        payload.displayBounds.width > 0
          ? window.innerWidth / payload.displayBounds.width
          : 1;
      cssToLogicalRef.current = scale;
      // Rescale every rect from display-logical px → CSS px so the
      // renderer can hit-test against event.clientX/Y (CSS px) and
      // render via inline `style.width` (CSS px) directly.
      const scaledWindows = payload.windows.map((w) => ({
        ...w,
        rect: {
          x: w.rect.x * scale,
          y: w.rect.y * scale,
          w: w.rect.w * scale,
          h: w.rect.h * scale
        },
        rawRect: {
          x: w.rawRect.x * scale,
          y: w.rawRect.y * scale,
          w: w.rawRect.w * scale,
          h: w.rawRect.h * scale
        }
      }));
      hitTestRef.current = windowHitTest(scaledWindows);
      // Enumeration may land after the user has already moved. The native
      // sample only seeds a show that has not received a local point.
      const cursor = lastMouseRef.current ?? (payload.cursor && {
        x: payload.cursor.x * scale, y: payload.cursor.y * scale
      });
      if (cursor && interactionRef.current.kind === "snap") {
        lastMouseRef.current = cursor;
        positionCrosshair(cursor.x, cursor.y);
        const next = snapAt(cursor.x, cursor.y);
        snapTargetRef.current = next;
        setSnapTarget(next);
        setSnapRect(rectForSnap(next));
      }
      document.body.dataset.windowListCount = String(payload.windows.length);
    });
    document.body.dataset.windowListReady = "1";
    // Diagnostic — push the renderer's view of the world back to
    // main so the user sees it in the regular terminal log next to
    // the `snap candidates` line, no DevTools console needed.
    // Reports innerWidth/Height (the CSS coord space the rect is
    // rendered in), devicePixelRatio (Retina factor), and screen
    // dims so we can compare against display.bounds + content size
    // on the main side.
    window.pwrsnapApi?.reportSelectorDiagnostics({
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      outerWidth: window.outerWidth,
      outerHeight: window.outerHeight,
      devicePixelRatio: window.devicePixelRatio,
      screenWidth: window.screen.width,
      screenHeight: window.screen.height
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  // Multi-display: the picks made on the other displays, from main.
  // useLayoutEffect for the same reason as the window-list subscription.
  useLayoutEffect(() => {
    const unsubscribe = window.pwrsnapApi?.onSelectorPeerPicks?.((payload: SelectorPeerPicks) => {
      if (!multiDisplayRef.current || payload.screenUrl !== resultScreenUrlRef.current) return;
      // Same css-per-logical factor the window list derives, from the
      // same two numbers — this can arrive first.
      const scale =
        payload.displayWidth > 0 ? window.innerWidth / payload.displayWidth : 1;
      cssToLogicalRef.current = scale;
      const toCss = (r: Rect): Rect => ({
        x: r.x * scale,
        y: r.y * scale,
        w: r.w * scale,
        h: r.h * scale
      });
      if (payload.dropAll === true) dropLocalPicks("all");
      else if (payload.drop !== undefined) dropLocalPicks(new Set(payload.drop));
      const next = payload.picks.map((p) => peerEntry(p.id, toCss(p.rect)));
      peerPicksRef.current = next;
      setPeerPicks(next);
      setSessionUnion(payload.union === null ? null : toCss(payload.union));
      if (payload.outputMode !== outputModeRef.current) {
        outputModeRef.current = payload.outputMode;
        setOutputMode(payload.outputMode);
      }
    });
    return () => {
      unsubscribe?.();
    };
    // Handlers read refs only.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Multi-display: tell main whenever this display's pick set or output
  // shape changes, so the other displays draw it and ↵ anywhere can
  // include it.
  useEffect(() => {
    if (!multiDisplay) return;
    reportPicks(picks);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiDisplay, picks, outputMode]);

  // The renderer's rects are in CSS pixels; main + screencapture expect
  // display-logical pixels. Scale back via the inverse of the snapshot's
  // css-to-logical factor. On standard displays this is 1.0 — no-op. On
  // scaled-mode Retina (e.g. inner=1460 logical=1920) it's ~1.315 and
  // corrects the doubling we'd otherwise see in the captured PNG. ONE
  // definition, used by every commit route and the multi-display pick
  // report — this is the most bug-prone arithmetic in the file and a
  // second copy could be fixed while the first stayed wrong.
  // X11 window edges can lie between logical pixels. Preserve them until
  // main converts to physical pixels. For a drawn region, round each edge
  // independently so the far edge matches where the user released.
  function toLogicalRect(r: Rect, preserveEdges = false): Rect {
    const inv = cssToLogicalRef.current > 0 ? 1 / cssToLogicalRef.current : 1;
    if (preserveEdges) {
      // Undo CSS scaling noise on integral window bounds (e.g. 500.00000000000006).
      const logical = (value: number): number => {
        const scaled = value * inv;
        const nearest = Math.round(scaled);
        return Math.abs(scaled - nearest) < 1e-9 ? nearest : scaled;
      };
      return { x: logical(r.x), y: logical(r.y), w: logical(r.w), h: logical(r.h) };
    }
    const x = Math.round(r.x * inv);
    const y = Math.round(r.y * inv);
    return {
      x,
      y,
      w: Math.max(1, Math.round((r.x + r.w) * inv) - x),
      h: Math.max(1, Math.round((r.y + r.h) * inv) - y)
    };
  }

  function logicalPick(pick: WindowSnapEntry): Rect {
    return toLogicalRect(pick.rawRect, pick.windowId >= 0);
  }

  /**
   * Multi-display: report this display's pick set to main. `extra`
   * carries the two requests that reach other displays — drop a window
   * another display picked, or drop the whole session's set.
   */
  function reportPicks(
    current: readonly WindowSnapEntry[],
    extra: { unpick?: number[]; clearAll?: boolean } = {}
  ): void {
    const screen = resultScreenUrlRef.current;
    if (!multiDisplayRef.current || screen === null) return;
    window.pwrsnapApi?.reportSelectorPicks?.({
      screenUrl: screen,
      picks: current.map((p) => ({ id: p.windowId, rect: logicalPick(p) })),
      outputMode: outputModeRef.current,
      ...extra
    });
  }

  /** Drop the named windows from THIS display's pick set, as removing
   *  their chips would. Main asks for it when another display unpicked a
   *  window both displays list. */
  function dropLocalPicks(ids: ReadonlySet<number> | "all"): void {
    const current = picksRef.current;
    const next = ids === "all" ? [] : current.filter((p) => !ids.has(p.windowId));
    if (next.length === current.length) return;
    picksRef.current = next;
    setPicks(next);
    const union = unionOfPicks(next);
    if (union === null) {
      dropToLiveSnap();
      return;
    }
    rectRef.current = union;
    setRect(union);
  }

  function findWindowAt(clientX: number, clientY: number): WindowSnapEntry | null {
    return hitTestRef.current?.at(clientX, clientY) ?? null;
  }

  function snapAt(clientX: number, clientY: number): SnapTarget {
    // Region mode = pure rect drag. We never snap to a window —
    // hovering does nothing. The user picks a rect by dragging.
    if (modeRef.current === "region") {
      return { kind: "display" };
    }
    const win = findWindowAt(clientX, clientY);
    return win !== null ? { kind: "window", entry: win } : { kind: "display" };
  }

  /**
   * Set the rect from a snap target.
   *
   * No-op while a pick set owns the frame: the rect is then the union
   * of the picks, and hovering another window must keep updating the
   * highlight (so "click to add" reads) without stomping it.
   */
  function setSnapRect(r: Rect): void {
    if (picksRef.current.length > 0) return;
    rectRef.current = r;
    setRect(r);
  }

  function rectForSnap(snap: SnapTarget): Rect {
    if (snap.kind === "window") {
      // window mode = always full-window (occlusion-free backing
      // buffer); auto mode = ⇧-opt-in. Default → use the
      // visible-region bbox (rect). The visual rect always matches
      // what would actually be captured at commit time, so the user
      // has no surprises.
      const wantFull = shiftRef.current || modeRef.current === "window";
      const src = wantFull ? snap.entry.rawRect : snap.entry.rect;
      return { x: src.x, y: src.y, w: src.w, h: src.h };
    }
    return displaySnapRect();
  }

  /**
   * True when multi-select is available at all.
   *
   * Video is excluded on purpose: a recording is one rectangular
   * stream, so a disjoint set of extents has nothing to mean there.
   * Offering the affordance and then silently flattening it to a
   * bounding box would be a lie.
   */
  function multiSelectAllowed(): boolean {
    return intentRef.current !== "video" && modeRef.current !== "region";
  }

  /**
   * True when this show offers a Record action at all.
   *
   * `intent === "video"` is excluded because there is nothing to
   * choose: that selector already commits to a recording, and the
   * chooser would offer "Record" next to a rect badged RECORD.
   */
  function recordOfferedByPolicy(): boolean {
    return (
      intentRef.current !== "video" &&
      quickActionRef.current !== "snap" &&
      // Multi-display: only the display holding the chooser offers it.
      chooserHeldRef.current
    );
  }

  /**
   * True when Record can honestly run against the CURRENT selection.
   *
   * The multi-pick guard is the seam multi-select left behind. Before
   * the chooser, `multiSelectAllowed()` could exclude video by reading
   * `intent`, because intent was fixed at hotkey time. The chooser moves
   * the decision to after the commit, so a user in `auto` mode can pick
   * three windows and only then reach for Record — and the commit
   * payload's `rect` is the union bounding box, which the recording path
   * is the only consumer of. Recording it would capture exactly the gaps
   * the picker just painted transparent, silently.
   *
   * A pick set of ONE is fine: the union box IS the extent, the commit
   * carries no `extents`, and the result is one rectangle.
   */
  function recordAvailable(): boolean {
    return (
      recordOfferedByPolicy() &&
      picksRef.current.length <= 1 &&
      // A recording is one display's rectangle; picks on another display
      // would make it a still of a different selection.
      peerPicksRef.current.length === 0
    );
  }

  /**
   * True when Burst can run against the CURRENT selection: the chooser
   * offers it (Record's policy gate, plus a backend main said can take a
   * burst) and the selection is one rectangle — a burst is a recording
   * underneath, with the same single-stream rule.
   */
  function burstAvailable(): boolean {
    return burstOfferedRef.current && recordAvailable();
  }

  /** Which action a bare ↵ (or the shutter) commits. */
  function primaryAction(): SelectorTerminalAction {
    if (terminalRef.current === "record" && recordAvailable()) return "record";
    if (terminalRef.current === "burst" && burstAvailable()) return "burst";
    return "snap";
  }

  /** True when ↵ starts the recorder at all — a recording or a burst. */
  function commitsTakeNow(): boolean {
    return commitsRecordingNow() || (intentRef.current !== "video" && primaryAction() === "burst");
  }

  /** True when ↵ makes a recording: the video selector, or Record mode. */
  function commitsRecordingNow(): boolean {
    return intentRef.current === "video" || primaryAction() === "record";
  }

  /**
   * Switch this show between Snap and Record. Record is refused where it
   * cannot run (a 2+-pick set, or a policy that does not offer it), so the
   * mode can never claim a recording that ↵ would not make. The ref moves
   * with the state for the once-registered key handler.
   */
  function chooseTerminal(next: SelectorTerminalAction): void {
    if (next === "record" && !recordAvailable()) return;
    if (next === "burst" && !burstAvailable()) return;
    if (next === "snap" && !recordOfferedByPolicy()) return;
    terminalRef.current = next;
    setTerminal(next);
  }

  /**
   * True when `S` is bound — only in Record mode, where it switches back.
   *
   * Defined in terms of `primaryAction()` rather than re-deriving the
   * mode, so the binding and the hint legend cannot disagree: the legend
   * branches on the same answer. At two or more picks Record is refused
   * and ↵ already snaps, so `S` has nothing to do there.
   */
  function snapKeyBound(): boolean {
    return primaryAction() !== "snap";
  }

  /**
   * True when `M` / `A` are bound — exactly where the source chips are
   * on screen.
   *
   * Read by BOTH the once-registered global keydown handler and the
   * hint legend, so the two cannot disagree about whether a key is
   * live. They did: the legend advertised `M` / `A` off the chip-render
   * terms alone, which are true in live snap with no pick set and
   * nothing latched — where `showHud` is false, so there are no chips
   * and no binding. The bar read `C rec cursor: on · M mic: on · A
   * system audio: on` with two of those three keys dead.
   *
   * Safe to call from JSX: every ref it reads is assigned during render
   * (see the block above `recordOffered`), and `hudShownRef` is set
   * before the return, so a render-time call sees this render's values.
   * It is a call rather than a `const` so the keydown handler — which
   * captured this scope once at mount — reads the CURRENT show's refs,
   * which the per-show IPC seed writes before React re-renders.
   *
   * A key can never be live under a chip the user cannot see: a bare
   * `M` that silently disarms the microphone is worse than no shortcut.
   */
  /** `K` arms the camera wherever its chip is on screen. */
  function cameraKeyBound(): boolean {
    return cameraOfferedRef.current && commitsRecordingNow() && hudShownRef.current;
  }

  function sourceKeysBound(): boolean {
    return (
      sourcesRef.current !== null && audioOfferedRef.current &&
      commitsRecordingNow() &&
      // The chips only render inside the HUD, and the HUD is not always up:
      // in live snap with no pick set and nothing latched, `showHud` is
      // false while the two terms above are both true. Without this the
      // keys were live under a chip the user could not see — pressing `M`
      // opened the microphone with no meter and no permission state
      // anywhere on screen, which is exactly what this predicate's contract
      // above says must never happen.
      hudShownRef.current
    );
  }

  /** True when `F` / `L` are bound: Burst is the mode and the HUD, where
   *  the caption under Burst shows the plan they change, is on screen. */
  function burstKeysBound(): boolean {
    return intentRef.current !== "video" && primaryAction() === "burst" && hudShownRef.current;
  }

  /** Take a new rate/limit for this take and every later one: the ref (read
   *  by the once-registered key handler), the state, and settings — the
   *  last only for the fields that changed. */
  function applyBurstOptions(next: BurstOptions): void {
    const recording = burstSettingsPatch(burstOptionsRef.current, next);
    burstOptionsRef.current = next;
    setBurstOptions(next);
    if (recording !== null) void dispatch("settings:write", { recording }).catch(() => undefined);
  }

  /** Step the burst's rate or limit, for this take and every later one. */
  function stepBurst(field: "fps" | "limitSeconds", direction: 1 | -1): void {
    applyBurstOptions(stepBurstOptions(burstOptionsRef.current, field, direction));
  }

  /** A rate or limit picked in the Burst card: this take and every later
   *  one, and — since setting how a burst runs means wanting one — Burst
   *  becomes the mode. */
  function setBurstFromCard(next: BurstOptions): void {
    applyBurstOptions(next);
    chooseTerminal("burst");
  }

  /** Flip one audio source for this take. */
  function toggleSource(kind: "microphone" | "systemAudio"): void {
    setSources((prev) => (prev === null ? prev : { ...prev, [kind]: !prev[kind] }));
  }

  /** The sources a commit ships, with the microphone named when it is on. */
  function committedSources(base: RecordingCapabilities): RecordingCapabilities {
    const { microphoneDevice: _stale, ...rest } = base;
    const label = micDeviceRef.current;
    return rest.microphone && label !== null ? { ...rest, microphoneDevice: { label } } : rest;
  }

  /**
   * Save a device pick. The in-show state moves first so the chip follows
   * at once; a write that fails costs only the memory of the pick, never
   * this take, which already uses it.
   */
  function saveDevice(
    key: "microphoneDevice" | "cameraDevice",
    preference: RecordingDevicePreference | null
  ): void {
    const recording =
      key === "microphoneDevice" ? { microphoneDevice: preference } : { cameraDevice: preference };
    void dispatch("settings:write", { recording }).catch(() => undefined);
  }

  /**
   * Drop the pick set WITHOUT touching the rect.
   *
   * The counterpart to `togglePick`'s empty branch, which re-derives
   * the rect from the cursor's snap. This one is for the gestures that
   * supply their own rect — free-draw, move, resize — where snapping
   * back would undo the very gesture that cleared the set. After this
   * the selection is a plain rect, so `commit()` takes the rect path
   * and the hand-adjusted geometry is what ships.
   */
  function clearPickSet(): void {
    // Multi-display: the set is the session's, so dropping it drops the
    // other displays' picks too.
    if (peerPicksRef.current.length > 0) {
      reportPicks([], { clearAll: true });
      peerPicksRef.current = [];
      setPeerPicks([]);
      setSessionUnion(null);
    }
    if (picksRef.current.length === 0) return;
    picksRef.current = [];
    setPicks([]);
    outputModeRef.current = "windows";
    setOutputMode("windows");
  }

  /**
   * Turn a LONE pick into an ordinary adjustable rect: drop the pick
   * and pin the snap target to the window that was picked — NOT to
   * whatever the cursor has since wandered over, which would tag the
   * commit with the wrong `snappedWindowId`. The rect is left alone; it
   * is already the pick's box.
   *
   * The two gestures that refine a lone pick both start here: the
   * first arrow key, and a press on one of its grippers. Returns false
   * (and does nothing) unless exactly one window is picked — above one
   * the rect is a derived union, and adjusting it would leave the
   * extents pinned to windows the box no longer matches.
   */
  function promoteLonePick(): boolean {
    if (picksRef.current.length !== 1) return false;
    const only = picksRef.current[0]!;
    clearPickSet();
    const promoted: SnapTarget = { kind: "window", entry: only };
    snapTargetRef.current = promoted;
    setSnapTarget(promoted);
    return true;
  }

  /**
   * Return to live snap, re-deriving the frame from whatever is under
   * the cursor.
   *
   * NOT the same as `resetToSnap`, which hard-sets the display rect.
   * Emptying a pick set has to land here: the user dropped a
   * selection, not the session, and snapping to the whole display
   * would turn the very next ↵ into a full-screen capture. Shared by
   * `togglePick`'s empty branch and Escape's pick branch so those two
   * routes out of a pick set cannot land in different places.
   */
  function dropToLiveSnap(): void {
    setInteraction({ kind: "snap" });
    const cursor = lastMouseRef.current;
    const snap =
      cursor === null ? ({ kind: "display" } as SnapTarget) : snapAt(cursor.x, cursor.y);
    setSnapTarget(snap);
    snapTargetRef.current = snap;
    const r = rectForSnap(snap);
    rectRef.current = r;
    setRect(r);
  }

  /**
   * Add or remove a window from the pick set, and re-derive the rect
   * from what's left. Emptying the set drops straight back to live
   * snap, so there is no "selected nothing" dead end.
   */
  function togglePick(entry: WindowSnapEntry): void {
    const current = picksRef.current;
    const removing = current.some((p) => p.windowId === entry.windowId);
    // Multi-display: a window straddling two displays is listed by both.
    // Picked on the other one, a click here removes it from there.
    if (
      !removing &&
      entry.windowId >= 0 &&
      peerPicksRef.current.some((p) => p.windowId === entry.windowId)
    ) {
      reportPicks(current, { unpick: [entry.windowId] });
      const remaining = peerPicksRef.current.filter((p) => p.windowId !== entry.windowId);
      peerPicksRef.current = remaining;
      setPeerPicks(remaining);
      return;
    }
    // Main's payload validator rejects the WHOLE payload past this
    // bound, and a rejected payload resolves the session as
    // `cancelled` — so without this the 65th pick did not fail loudly,
    // it silently discarded the capture at commit time, looking exactly
    // like an Escape. Refuse the add instead; removals always proceed.
    if (!removing && current.length >= MAX_SELECTOR_EXTENTS) return;
    const next = removing
      ? current.filter((p) => p.windowId !== entry.windowId)
      : [...current, entry];
    picksRef.current = next;
    setPicks(next);
    // Below two picks the union box IS the extent, so the output-shape
    // control and the `T` binding both disappear. Snap back to the
    // default or the user is stranded in `rectangle` with no key and no
    // button to leave it — and the next pick they add inherits it.
    if (next.length + peerPicksRef.current.length < 2) {
      outputModeRef.current = "windows";
      setOutputMode("windows");
    }
    const union = unionOfPicks(next);
    if (union === null) {
      // Last pick removed — back to live snap under the cursor.
      dropToLiveSnap();
      return;
    }
    // The union box IS the rect from here on: it is what a RECTANGLE
    // commit captures, what `rectIsMeaningful` gates on, and what main
    // validates. `extents` rides alongside it as the mask.
    rectRef.current = union;
    setRect(union);
    // Multi-select owns the frame; handles and nudge don't apply to a
    // derived union, so park the interaction in snap and let the pick
    // set drive.
    setInteraction({ kind: "snap" });
  }

  function submitSelection(
    payload: Parameters<NonNullable<Window["pwrsnapApi"]>["submitRegion"]>[0]
  ): void {
    // Echo the opaque frozen generation for both commit and cancel. A reused
    // renderer may still have an older result queued when the next show starts.
    const result = {
      ...payload,
      ...(resultScreenUrlRef.current !== null ? { screenUrl: resultScreenUrlRef.current } : {})
    };
    window.pwrsnapApi?.submitRegion(result);
  }

  /**
   * Submit the selection with a terminal action.
   *
   * `action` is stamped on the payload ONLY for a recording. A snap
   * commit is byte-identical to what it has always been, and main reads
   * a missing `action` as "snap" — so every pre-chooser call site and
   * every fixed-`snap` show keep exactly their old wire shape.
   */
  function commit(action: SelectorTerminalAction = primaryAction(), micChecked = false): void {
    if (submittedRef.current) return;
    // A recording is one rectangular stream, so Record is dead against a
    // 2+-pick set (see recordAvailable). The HUD button is disabled and
    // `R` is unbound there; this is the last line, in case a stale
    // caller reaches commit("record") anyway. Doing nothing matches what
    // the user can see — it must never fall through to a snap they did
    // not ask for, nor to a recording of the gaps.
    if (action === "record" && !recordAvailable()) return;
    if (action === "burst" && !burstAvailable()) return;
    // A burst bakes the cursor like a recording does, and ships no
    // sources: it records no sound, and main refuses a burst that asks
    // for any.
    const isBurst = intentRef.current !== "video" && action === "burst";
    // Video-only fields (the cursor bake) ride along for BOTH ways a
    // commit can become a recording: the dedicated video selector, and
    // the chooser's Record.
    const isRecording = intentRef.current === "video" || action === "record";
    if (isRecording && !cameraReadyRef.current) return;
    // The check at Record. When the microphone was never opened (a Quick
    // Capture that only offers Record), the chip is showing the saved
    // name and the recorder would be asked for it. If that device has
    // gone, say so here and do not start: the picker opens, which opens
    // the default with the "not connected" note, and the next Record
    // takes the default the chip now names. The recorder still refuses a
    // device that goes between here and the start.
    const savedMic = micPreferenceRef.current;
    if (
      isRecording &&
      !micChecked &&
      sourcesRef.current?.microphone === true &&
      micDeviceRef.current !== null &&
      !micOpenRef.current &&
      savedMic !== null
    ) {
      if (micCheckInFlightRef.current) return;
      micCheckInFlightRef.current = true;
      const generation = micCheckGenRef.current;
      void savedMicrophonePresence(savedMic).then((presence) => {
        if (generation !== micCheckGenRef.current || submittedRef.current) return;
        micCheckInFlightRef.current = false;
        if (presence !== "missing") {
          commit(action, true);
          return;
        }
        // The picker opens on the chip, which only Record mode draws.
        chooseTerminal("record");
        setMicPickerRequest((n) => n + 1);
      });
      return;
    }
    // Multi-window pick wins over the single-target path when the user
    // has one. Its rect is the union box, so everything downstream in
    // main — validation, source-app resolution, cursor placement —
    // behaves exactly as it does for a plain rect capture.
    // Re-check the capability, don't just trust that the pick set could
    // only have been built where multi-select is allowed. A set can
    // outlive the mode it was built in (main re-shows this pre-warmed
    // window with a new mode signal), and shipping `extents` on a video
    // commit would record the bounding box of windows the user picked
    // in an abandoned session and never re-confirmed.
    const activePicks = multiSelectAllowed() ? picksRef.current : [];
    // Multi-display with picks on other displays: ↵ here captures the
    // whole session's set. Main folds the other displays' picks into
    // these and recomputes the union box, so `rect` is only a hint.
    if (multiSelectAllowed() && multiDisplayRef.current && peerPicksRef.current.length > 0) {
      const union = unionOfPicks([...activePicks, ...peerPicksRef.current]) ?? displaySnapRect();
      submittedRef.current = true;
      submitSelection({
        ok: true,
        rect: toLogicalRect(union, true),
        displayId,
        extents: activePicks.map(logicalPick),
        extentIds: activePicks.map((p) => p.windowId),
        outputMode: outputModeRef.current,
        mergePeers: true
      });
      resetToSnap();
      return;
    }
    if (activePicks.length > 0) {
      const union = unionOfPicks(activePicks);
      if (union === null || !rectIsMeaningful(union)) {
        cancel();
        return;
      }
      // A pick set of ONE is still the old single-window capture, and
      // in the two places that mean "full window" — `window` mode, and
      // ⇧ in auto mode — it must keep routing to the backing-buffer
      // path so a covered window still comes out whole. Masking is a
      // crop of the frozen screen and cannot do that. With 2+ picks
      // there is no backing-buffer option, so the mask is the only
      // answer and the mode question disappears.
      if (activePicks.length === 1) {
        const only = activePicks[0]!;
        // A whole-display pick has no window behind it: no source-window
        // tag and no full-window capture.
        const isWindow = only.windowId >= 0;
        const wantFull = isWindow && (modeRef.current === "window" || shiftRef.current);
        submittedRef.current = true;
        submitSelection({
          ok: true,
          rect: logicalPick(only),
          displayId,
          ...(isWindow ? { snappedWindowId: only.windowId } : {}),
          ...(action === "record" || isBurst ? { action } : {}),
          ...(isRecording || isBurst ? { captureCursor: captureCursorRef.current } : {}),
          ...(isBurst ? { burst: burstOptionsRef.current } : {}),
          ...(isRecording && sourcesRef.current !== null
            ? { sources: committedSources(sourcesRef.current) }
            : {}),
          // No `extents`. A one-window mask covers its own union box
          // edge to edge, so it can only ever produce the same pixels
          // as the plain crop — at the cost of a decode + composite in
          // main. Sending the rect alone keeps a single-window Quick
          // Capture byte-identical to what it has always been.
          ...(wantFull ? { fullWindow: true } : {})
        });
        resetToSnap();
        return;
      }
      const firstWindowPick = activePicks.find((p) => p.windowId >= 0);
      submittedRef.current = true;
      submitSelection({
        ok: true,
        rect: toLogicalRect(union, true),
        displayId,
        extents: activePicks.map(logicalPick),
        outputMode: outputModeRef.current,
        // The first pick names the capture's source app. Without it a
        // multi-window union's centre often lands on empty desktop and
        // the record gets no source app at all. (A whole-display pick
        // names none; the first WINDOW pick does.)
        ...(firstWindowPick !== undefined ? { snappedWindowId: firstWindowPick.windowId } : {}),
        // Ids ride along when main needs them: to merge picks across
        // displays, and for a set, where each capture names its own
        // source window.
        ...(multiDisplayRef.current || outputModeRef.current === "set"
          ? { extentIds: activePicks.map((p) => p.windowId) }
          : {})
      });
      resetToSnap();
      return;
    }
    const r = rectRef.current;
    // Refuse to submit only when the rect has truly zero usable area
    // (no real drag happened). A long thin strip — e.g. 200×1 to grab
    // a status bar — is a legitimate user intent and should commit.
    if (!rectIsMeaningful(r)) {
      cancel();
      return;
    }
    const snap = snapTargetRef.current;
    // A "window snap commit" can happen from any interaction state
    // when we have a window snap target — not just live `snap`. In
    // window-mode the user clicks once, the pending → adjusting flow
    // commits with snap=window even after the brief mouseup.
    // A promoted whole-display pick rides a `window` snap target but has
    // no window behind it (negative id): no tag, no full-window path.
    const fromWindowSnap = snap.kind === "window" && snap.entry.windowId >= 0;
    // An empty display or a window list still in transit is never a
    // window target. Peer picks and local pick sets were handled above.
    if (modeRef.current === "window" && !fromWindowSnap && window.pwrsnapApi?.platform === "linux") return;
    // `screencapture -l` captures the window's own backing buffer and
    // NEVER reads `rect`, so opting into it is only honest while the
    // rect still IS the window. Once the user has nudged or resized it
    // — which the arrow-key promotion now makes reachable in `window`
    // mode, where every commit would otherwise take that path — the
    // full-window route would silently throw the adjustment away and
    // return the un-nudged window.
    const rectIsWholeWindow =
      fromWindowSnap &&
      r.x === snap.entry.rawRect.x &&
      r.y === snap.entry.rawRect.y &&
      r.w === snap.entry.rawRect.w &&
      r.h === snap.entry.rawRect.h;
    const wantFull =
      rectIsWholeWindow && (shiftRef.current || modeRef.current === "window");
    submittedRef.current = true;
    submitSelection({
      ok: true,
      rect: toLogicalRect(r, fromWindowSnap),
      displayId,
      // snappedWindowId tags the commit when the user clicked
      // straight from a window snap. Used by main for source-app
      // metadata even when fullWindow is false. Once the user
      // adjusts the rect (drag / resize) the windowId promise no
      // longer holds — the renderer leaves snap mode for adjusting,
      // and we don't include it.
      ...(fromWindowSnap ? { snappedWindowId: snap.entry.windowId } : {}),
      // fullWindow opts into the `screencapture -l <id>` path —
      // valid when (a) we have a windowId AND ⇧ is held at commit,
      // OR (b) the selector is in 'window' mode (always full-window
      // by definition). The default (no ⇧, mode='auto'|'region')
      // goes through the rect path, which captures whatever's
      // literally on screen including overlapping windows.
      ...(wantFull ? { fullWindow: true } : {}),
      // The chooser's Record. Absent for a snap, so a still capture's
      // payload is unchanged from before the chooser existed.
      ...(action === "record" || isBurst ? { action } : {}),
      // Recording-only: the cursor choice for this recording. Read from
      // the ref (not state) because this commit closure is captured once
      // at mount by the global keydown listener. Omitted for image
      // captures, which don't consume it yet (Phase 3).
      ...(isRecording || isBurst ? { captureCursor: captureCursorRef.current } : {}),
      // Burst-only: the rate and limit, read from the ref for the same reason.
      ...(isBurst ? { burst: burstOptionsRef.current } : {}),
      // Recording-only: the audio sources armed on the chips. Same ref
      // read, same reason. Omitted when main never seeded them, which
      // leaves main on the persisted defaults rather than letting a
      // renderer that was never asked answer for the user.
      ...(isRecording && sourcesRef.current !== null ? { sources: committedSources(sourcesRef.current) } : {})
    });
    // Full reset, same as the pick path above. Hand-rolling a partial
    // one here left `shiftHeld` / `spaceHeld` latched: the ⇧ keyup is
    // lost once main hides the window, so the next show of this
    // pre-warmed selector started with full-window armed and a bare ↵
    // shipped `fullWindow: true` again.
    resetToSnap();
  }

  // Reset the selector to live-snap mode WITHOUT submitting anything to
  // main. This is the "step back" half of the Escape behavior — purely
  // client-side, so it never triggers the main-side cancel choreography
  // (float-over cancel → hideSelector → previous-app reactivation).
  // Clear any staged discard-pending state (the ref + the CSS dim). Safe
  // to call from any reset path; idempotent.
  function clearDiscardPending(): void {
    discardingRef.current = false;
    document.body.dataset.discarding = "false";
  }

  function resetToSnap(): void {
    micCheckGenRef.current += 1;
    micCheckInFlightRef.current = false;
    if (submittedRef.current) {
      setCameraOffered(false);
      cameraOfferedRef.current = false;
      setCameraOn(false);
      // Release the microphone. Its stream follows Record mode, so leaving
      // the mode set kept the `getUserMedia` stream — and the macOS orange
      // indicator — alive after the selector was dismissed: `hideSelector()`
      // only blurs and hides this pre-warmed window, so the React tree and
      // its effects survive and the monitor's cleanup never runs. The next
      // show re-seeds the mode from its policy.
      //
      // Only on the way out. Escape stepping back from a selection lands
      // here too, and the show goes on: a Record mode the user chose, or
      // the `record` policy's, must survive redrawing the rectangle, or the
      // next ↵ takes a still nobody asked for.
      terminalRef.current = "snap";
      setTerminal("snap");
    }
    setInteraction({ kind: "snap" });
    setSnapTarget({ kind: "display" });
    setRect(displaySnapRect());
    setShiftHeld(false);
    setSpaceHeld(false);
    // Drop the pick set too. The selector windows are pre-warmed and
    // reused, so anything left here would surface on the next show.
    picksRef.current = [];
    setPicks([]);
    setOutputMode("windows");
    // Peer picks belong to the session, not to this display's gesture:
    // drop them only on the way out. A mid-session step back that
    // cleared them here would hide picks main still holds.
    if (submittedRef.current) {
      peerPicksRef.current = [];
      setPeerPicks([]);
      setSessionUnion(null);
    }
    // Same for an armed-but-unreleased pick: ↵ can commit while the
    // button is still down, and the press must not outlive the
    // selection it was part of.
    pendingPickRef.current = null;
    // A reset can interrupt a staged discard (Esc held during pending);
    // drop the dim + flag so they don't survive into the next gesture or
    // the next show of this pre-warmed window.
    clearDiscardPending();
  }

  function cancel(): void {
    if (submittedRef.current) return;
    // The real exit: tell main to tear the selector down, then reset
    // local state so a re-shown (pre-warmed) window starts clean.
    submittedRef.current = true;
    submitSelection({ ok: false });
    resetToSnap();
  }

  // Single source of Escape semantics, called by BOTH the direct
  // keydown path and the forwarded-IPC path so they can't drift:
  //   - committed pick (anything but snap) → step back to snap, no submit
  //   - already in snap (nothing picked)   → exit (cancel → submit)
  // The time guard swallows a second Escape within ESCAPE_DEDUPE_MS so a
  // single physical press delivered via both paths can't step-back-then-
  // cancel. The window is far shorter than any deliberate second press,
  // so "Esc, Esc to exit" still works; it is NOT re-armed on mousemove —
  // a stray cursor move must not be able to defeat the de-dupe.
  function handleEscape(): void {
    const now = performance.now();
    if (now - lastEscapeRef.current < ESCAPE_DEDUPE_MS) return;
    lastEscapeRef.current = now;
    // A pick set is a committed selection, exactly like an adjusting
    // rect: the first Escape drops it, a second one exits. Checked
    // before the interaction kind because togglePick parks the
    // interaction in `snap` while picks are live.
    if (picksRef.current.length > 0 || peerPicksRef.current.length > 0) {
      // Drop the SET, not the session — and land where removing the
      // last chip lands. `resetToSnap()` hard-sets the display rect,
      // so Escaping a lone pick used to leave the whole screen armed
      // and the very next ↵ captured it.
      clearPickSet();
      dropToLiveSnap();
      clearDiscardPending();
      return;
    }
    if (interactionRef.current.kind !== "snap") {
      resetToSnap();
    } else {
      cancel();
    }
  }

  useEffect(() => {
    function getHandleFromTarget(target: EventTarget | null): HandleId | null {
      if (!(target instanceof HTMLElement)) return null;
      const handle = target.dataset.handle;
      if (handle === undefined) return null;
      return ALL_HANDLES.includes(handle as HandleId) ? (handle as HandleId) : null;
    }

    function isInsideCurrentRect(clientX: number, clientY: number): boolean {
      return isPointInsideRect(rectRef.current, clientX, clientY);
    }

    // True when the mousedown landed on a border move-band (the thin
    // inner-edge strips rendered while adjusting). Detected via the
    // element's `data-move` attribute, mirroring the `data-handle`
    // resize-handle pattern — so the 8 resize handles (z-index above
    // the bands) naturally win where they overlap an edge band.
    function isMoveBandTarget(target: EventTarget | null): boolean {
      return target instanceof HTMLElement && target.dataset.move !== undefined;
    }

    // True when the keydown originated on a focused HUD button. The
    // window-level handler must yield Enter and Space to those — they
    // are the keys that ACTIVATE a button, and preventDefault-ing them
    // makes the bar reachable by Tab but impossible to use.
    function isHudButtonFocused(target: EventTarget | null): boolean {
      return (
        target instanceof HTMLElement && target.closest("[data-region-hud] button") !== null
      );
    }

    function lastCursor(): { x: number; y: number } {
      // Approximate cursor — onMouseMove keeps `lastMouseRef.current`
      // current; falls back to viewport center if we have nothing yet.
      const v = viewport();
      return lastMouseRef.current ?? { x: v.width / 2, y: v.height / 2 };
    }

    function onKeyDown(event: KeyboardEvent): void {
      // Track ⇧ in snap mode: full-window capture opt-in. The rect
      // expands from the visible-region bbox to the full window
      // bounds + the chip text changes + commit sends fullWindow:true.
      // Disabled in 'region' and 'window' modes — those modes have
      // explicit semantics; ⇧ is meaningless there. Also disabled once
      // a pick set exists: the rect is then the derived union, and
      // `setSnapRect` refuses to overwrite it (so a raw `setRect` here
      // would corrupt it with no way back).
      if (
        event.key === "Shift" &&
        !shiftRef.current &&
        modeRef.current === "auto" &&
        picksRef.current.length === 0 &&
        (interactionRef.current.kind === "snap" || interactionRef.current.kind === "pending")
      ) {
        const target = snapTargetRef.current;
        if (target.kind === "window") {
          setShiftHeld(true);
          setSnapRect({
            x: target.entry.rawRect.x,
            y: target.entry.rawRect.y,
            w: target.entry.rawRect.w,
            h: target.entry.rawRect.h
          });
          return;
        }
      }
      if (event.key === "Escape") {
        event.preventDefault();
        handleEscape();
        return;
      }
      // Enter and Space are how a keyboard user ACTIVATES a focused
      // button, and this window-level handler would otherwise
      // preventDefault them out from under one. `adjusting` does not
      // intercept Tab (that branch requires `kind === "snap"`), so focus
      // really does traverse into the HUD — and Enter there ran
      // `commit()` with its default argument, i.e. `primaryAction()`, so
      // tabbing to Record and pressing Enter took a SCREENSHOT. Let the
      // button's own handler win whenever focus is inside it; every
      // other key (Escape, R, S, C, arrows) still works globally.
      if (event.key === "Enter" && !isHudButtonFocused(event.target)) {
        event.preventDefault();
        commit();
        return;
      }
      // Snap-vs-Record chooser. `R` switches to Record mode and `S` back
      // to Snap; ↵ then commits whichever is chosen. Neither commits on
      // its own: the sources show up in Record mode, and the user has to
      // be able to look at them before the take starts. Both are bare-key
      // bindings, so they are guarded against modifiers — ⌘R is Reload in
      // a dev build and ⌃R is a shell history search the user may have
      // muscle-memory for.
      // `?` shows or hides the keyboard legend, like the "?" button.
      if (event.key === "?" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        event.preventDefault();
        setHintOpen((open) => !open);
        return;
      }
      if (
        (event.key === "r" || event.key === "R") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        recordAvailable()
      ) {
        event.preventDefault();
        chooseTerminal("record");
        return;
      }
      if (
        (event.key === "b" || event.key === "B") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        burstAvailable()
      ) {
        // Burst mode: same rules as `R` — choosing, not committing.
        event.preventDefault();
        chooseTerminal("burst");
        return;
      }
      if (
        (event.key === "s" || event.key === "S") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        snapKeyBound()
      ) {
        event.preventDefault();
        chooseTerminal("snap");
        return;
      }
      if (
        (event.key === "t" || event.key === "T") &&
        picksRef.current.length + peerPicksRef.current.length > 1
      ) {
        // Flip the output shape. Only bound at two or more picks: with
        // one, the union box IS the extent, so both modes produce the
        // same pixels and the key would be a no-op the user could not
        // explain.
        event.preventDefault();
        setOutputMode((prev) => NEXT_OUTPUT_MODE[prev]);
        return;
      }
      if (
        (event.key === "c" || event.key === "C") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        commitsTakeNow()
      ) {
        // Recording-only: toggle whether the recording bakes in the
        // mouse cursor. The HUD reflects the current state; the value
        // rides the commit payload to `recording:start`. Bound wherever
        // ↵ makes a recording — the dedicated video selector, and Record
        // mode.
        //
        // Modifier-guarded: ⌘C is muscle memory everywhere, and must not
        // silently flip a recording default.
        event.preventDefault();
        setCaptureCursor((prev) => !prev);
        return;
      }
      if (
        (event.key === "m" || event.key === "M") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        sourceKeysBound()
      ) {
        // Recording-only: arm / disarm the microphone for this take.
        // Modifier-guarded for the same reason `C` is — these are live
        // on the snap path too, and ⌘M is a window command everywhere.
        event.preventDefault();
        toggleSource("microphone");
        return;
      }
      if (
        (event.key === "a" || event.key === "A") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        sourceKeysBound()
      ) {
        // Recording-only: arm / disarm system audio. `A` and not `S`:
        // `S` is the chooser's Snap key wherever Record is primary, and
        // a key that means "take a still" in one policy and "toggle
        // audio" in another is the kind of collision that only shows up
        // once, in a recording someone cared about.
        event.preventDefault();
        toggleSource("systemAudio");
        return;
      }
      if (
        (event.key === "k" || event.key === "K") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        cameraKeyBound()
      ) {
        // Recording-only: arm / disarm the camera track for this take.
        event.preventDefault();
        setCameraOn((prev) => !prev);
        return;
      }
      if (
        (event.key === "f" || event.key === "F" || event.key === "l" || event.key === "L") &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        burstKeysBound()
      ) {
        // Burst-only: step the rate (`F`) or the limit (`L`); ⇧ steps
        // back. Modifier-guarded like the source keys: ⌘F and ⌘L are
        // find and the location bar everywhere else. A held key is one
        // step: auto-repeat would spin the value and save settings (a file
        // write and a broadcast to every window) once per repeat.
        event.preventDefault();
        if (event.repeat) return;
        stepBurst(event.key === "f" || event.key === "F" ? "fps" : "limitSeconds", event.shiftKey ? -1 : 1);
        return;
      }
      if (event.key === "Tab" && interactionRef.current.kind === "snap") {
        // Tab cycles through windows whose raw bounds also contain
        // the cursor — useful for capturing a window mostly hidden
        // under another. Walks forward in z-order on Tab, backward
        // on Shift+Tab.
        event.preventDefault();
        const cur = lastCursor();
        if (modeRef.current === "region") return;
        const target = snapTargetRef.current;
        const entry = hitTestRef.current?.cycle(
          cur.x, cur.y, target.kind === "window" ? target.entry : null, event.shiftKey
        );
        if (!entry) return;
        const next: SnapTarget = { kind: "window", entry };
        snapTargetRef.current = next;
        setSnapTarget(next);
        setSnapRect(rectForSnap(next));
        return;
      }
      if (event.key === " " && !spaceRef.current && !isHudButtonFocused(event.target)) {
        // Space-hold: convert any subsequent mousedown into a move
        // anchored on the current rect, even when the cursor is
        // outside. Only useful during adjusting; in snap mode there's
        // nothing to move around.
        //
        // Skipped while a HUD button has focus: `adjusting` is exactly
        // when the chooser bar is up, so this branch would swallow the
        // Space that activates the focused button and leave the user
        // with a grab cursor instead of the action they pressed.
        if (interactionRef.current.kind === "adjusting") {
          event.preventDefault();
          setSpaceHeld(true);
        }
        return;
      }
      // Arrow-key nudge. Normally only while adjusting (no live drag)
      // — but a LONE pick promotes into adjusting on the first arrow
      // (see promoteLonePick). Clicking a window used to land in
      // `adjusting` directly, so the arrows moved it; now a click
      // picks, and without this the keys would be silently dead on the
      // very selection they used to nudge.
      const isArrowKey =
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown";
      if (interactionRef.current.kind !== "adjusting") {
        if (!isArrowKey) return;
        if (interactionRef.current.kind !== "snap") return;
        if (!promoteLonePick()) return;
        setInteraction({ kind: "adjusting" });
      }
      const r = rectRef.current;
      const step = event.shiftKey ? NUDGE_PX_SHIFT : NUDGE_PX;
      let dx = 0;
      let dy = 0;
      if (event.key === "ArrowLeft") dx = -step;
      else if (event.key === "ArrowRight") dx = step;
      else if (event.key === "ArrowUp") dy = -step;
      else if (event.key === "ArrowDown") dy = step;
      else return;
      event.preventDefault();
      setRect(clampRectToViewport({ x: r.x + dx, y: r.y + dy, w: r.w, h: r.h }, viewport()));
    }

    function onKeyUp(event: KeyboardEvent): void {
      if (event.key === " ") {
        setSpaceHeld(false);
      }
      if (event.key === "Shift" && shiftRef.current) {
        setShiftHeld(false);
        // Restore the visible-region rect when ⇧ is released — full-
        // window mode is opt-in only while the modifier is held.
        const target = snapTargetRef.current;
        if (
          target.kind === "window" &&
          (interactionRef.current.kind === "snap" || interactionRef.current.kind === "pending")
        ) {
          setSnapRect({
            x: target.entry.rect.x,
            y: target.entry.rect.y,
            w: target.entry.rect.w,
            h: target.entry.rect.h
          });
        }
      }
    }

    /**
     * The window this mousedown would pick, or null if the press is
     * not a pick candidate at all.
     *
     * Called on mousedown, but deliberately does NOT act: the answer
     * is stashed and only consumed if the button comes back up without
     * the pointer travelling far enough to be a drag. That deferral is
     * what lets Quick Capture bind a plain click to "pick this window"
     * while a plain drag still free-draws a region — on press those two
     * gestures are indistinguishable, and in `auto` mode almost every
     * region drag starts on top of some window, so resolving the
     * ambiguity eagerly has to sacrifice one of them. It used to
     * sacrifice picking: `auto` required ⌘-click, which meant the
     * headline capture path could not pick a second window at all.
     *
     *   - `window` mode: every press over a window is a candidate.
     *   - `auto` mode: likewise. A modifier is no longer required —
     *     ⌘/⌃ still work, since they change nothing about a press that
     *     is already a candidate.
     *   - `region` mode and video intent: never (see
     *     multiSelectAllowed).
     */
    function pickCandidateFor(event: MouseEvent): WindowSnapEntry | null {
      if (!multiSelectAllowed()) return null;
      // Prefer the LIVE SNAP TARGET when the press lands inside it.
      // `findWindowAt` returns the frontmost window at the point, but
      // Tab exists precisely to reach a window buried under another —
      // it moves `snapTargetRef` without moving the cursor, so a bare
      // re-hit-test would highlight the buried window and then pick the
      // one on top of it. In `window` mode Tab is the ONLY way to reach
      // an occluded window, and the hint advertises it in both modes.
      const snap = snapTargetRef.current;
      if (
        snap.kind === "window" &&
        containsWindowPoint(snap.entry, event.clientX, event.clientY)
      ) {
        return snap.entry;
      }
      const hit = findWindowAt(event.clientX, event.clientY);
      // Multi-display: bare desktop picks the whole display, so several
      // full screens are just several picks. `auto` only — `window` mode
      // is a window picker.
      if (hit === null && multiDisplayRef.current && modeRef.current === "auto") {
        return displayPickEntry();
      }
      return hit;
    }

    // Multi-display: the keyboard and the chooser follow the pointer.
    // Without this the selector on the hotkey's display keeps both until
    // the user clicks elsewhere: ↵ over another display commits the first
    // one's stale selection, and Burst / Record stay on a display the user
    // is not capturing. Moves are throttled (main ignores repeats anyway);
    // a press asks at once.
    function claimThisDisplay(press: boolean): void {
      if (!multiDisplayRef.current) return;
      if (document.hasFocus() && chooserHeldRef.current) return;
      const now = performance.now();
      const screen = resultScreenUrlRef.current;
      if (screen === null || (!press && now - lastFocusRequestRef.current <= 200)) return;
      lastFocusRequestRef.current = now;
      window.pwrsnapApi?.requestSelectorFocus?.({ screenUrl: screen });
    }

    function onMouseDown(event: MouseEvent): void {
      if (event.button !== 0) return;
      claimThisDisplay(true);
      // The HUD is the one region of the overlay that owns its own
      // clicks. Bail before preventDefault so the button receives
      // focus and its onClick fires normally; treating a HUD press as
      // a canvas gesture would toggle a pick under the bar.
      if (
        event.target instanceof Element &&
        event.target.closest("[data-region-hud]") !== null
      ) {
        return;
      }
      event.preventDefault();
      const handle = getHandleFromTarget(event.target);
      const i = interactionRef.current;

      // A lone pick's grippers. Ahead of the multi-select intercept for
      // the same reason the adjusting handles are: a window almost
      // always lies under a gripper, so letting the intercept see the
      // press would toggle a pick instead of starting the trim. The
      // press promotes the pick exactly as the first arrow key does,
      // then runs as an ordinary resize — so on release the user is in
      // `adjusting` with every refinement it offers.
      //
      // The resize starts from the pick's ON-SCREEN box, the same box
      // the grippers are drawn on. A window hanging off the display
      // keeps its off-screen part in `rawRect`, and measuring the drag
      // from there would leave the grabbed edge trailing the cursor.
      if (handle !== null && i.kind === "snap" && picksRef.current.length === 1) {
        const start = intersectRectWithViewport(rectRef.current, viewport());
        if (start !== null && promoteLonePick()) {
          pendingPickRef.current = null;
          rectRef.current = start;
          setRect(start);
          setInteraction({
            kind: "resizing",
            handle,
            startMouse: { x: event.clientX, y: event.clientY },
            startRect: start
          });
          return;
        }
      }

      // Multi-select intercept. It sits ahead of the SNAP/DRAW branches
      // — a pick is not a discard — but BEHIND the adjusting
      // affordances below: a press on a resize handle or a border
      // move-band is unambiguously a gesture on the committed rect, and
      // a window almost always lies under those few pixels, so
      // intercepting first made handles and move-bands unusable.
      const onAdjustAffordance =
        i.kind === "adjusting" &&
        (handle !== null ||
          spaceRef.current ||
          isMoveBandTarget(event.target) ||
          // A press INSIDE a committed rect belongs to that rect — it
          // stages the discard/keep below. Letting the pick intercept
          // take it destroyed the selection outright: a window sits
          // under almost every rect in `auto` mode, so a single click
          // anywhere inside a free-drawn or hand-resized region
          // replaced it with that window's bounds, with no undo and
          // with the hint still advertising only `drag redraw`.
          isInsideCurrentRect(event.clientX, event.clientY));
      pendingPickRef.current = null;
      if (!onAdjustAffordance) {
        const hit = pickCandidateFor(event);
        if (hit !== null) {
          // Arm the pick and go straight to `pending`. We deliberately
          // skip the adjusting branches below — in particular the
          // interior "staged discard", which would dim the rect for a
          // press that is about to become a pick. If the pointer
          // travels, `pending` promotes to `drawing` and the armed pick
          // is dropped; if it doesn't, mouseup consumes it.
          pendingPickRef.current = hit;
          setInteraction({
            kind: "pending",
            startX: event.clientX,
            startY: event.clientY,
            snapAtPress: snapTargetRef.current
          });
          return;
        }
        // On Linux there is no display commit in window mode. Entering
        // adjustment here would cover every subsequent click with a
        // full-screen rect and leave the user unable to pick a window.
        if (modeRef.current === "window" && window.pwrsnapApi?.platform === "linux") return;
        // Pressed the desktop with picks live. Go to `pending` with no
        // snap captured: a click keeps the set (mouseup's picks guard
        // below), a drag past threshold replaces it with a free-drawn
        // region. Returning outright here — the previous behavior —
        // kept the set safe but also made it impossible to START a
        // region drag from empty desktop once anything was picked.
        if (picksRef.current.length > 0) {
          setInteraction({
            kind: "pending",
            startX: event.clientX,
            startY: event.clientY,
            snapAtPress: null
          });
          return;
        }
      }

      // Adjusting → handle drag = resize. A pick set parks the
      // interaction in `snap`, so it cannot currently be live here;
      // the clear is belt-and-braces so that a hand-adjusted rect can
      // never lose to stale extents at commit if that ever changes.
      if (handle !== null && i.kind === "adjusting") {
        clearPickSet();
        setInteraction({
          kind: "resizing",
          handle,
          startMouse: { x: event.clientX, y: event.clientY },
          startRect: rectRef.current
        });
        return;
      }

      // Adjusting → Space-held OR a border move-band = move. The
      // border band is the discoverable mouse affordance (interior drag
      // now redraws); Space+drag stays as the keyboard-modifier path.
      if (i.kind === "adjusting" && (spaceRef.current || isMoveBandTarget(event.target))) {
        clearPickSet();
        setInteraction({
          kind: "moving",
          startMouse: { x: event.clientX, y: event.clientY },
          startRect: rectRef.current
        });
        return;
      }

      // Adjusting → interior mousedown NO LONGER moves the pick. It
      // stages a discard: a drag past threshold free-draws a brand-new
      // region (replace), a click-without-drag keeps the current
      // selection. We leave rect + snapTarget untouched, so the keep
      // case needs no restore — crucially NOT re-deriving via
      // rectForSnap, which would blow a free-drawn rect up to the whole
      // screen.
      if (i.kind === "adjusting" && isInsideCurrentRect(event.clientX, event.clientY)) {
        discardingRef.current = true;
        document.body.dataset.discarding = "true";
        // Fall through into pending below (snapAtPress carries the
        // current snap for any non-keep accounting).
      } else if (i.kind === "adjusting") {
        // Adjusting → click OUTSIDE the rect: drop to the snap under
        // the cursor (existing behavior). Not a discard-keep.
        const next = snapAt(event.clientX, event.clientY);
        setSnapTarget(next);
        setRect(rectForSnap(next));
        discardingRef.current = false;
        // Fall through into pending.
      }

      // From snap (or just-dropped/discarded-from-adjusting): start
      // pending. We don't transition to drawing yet — we wait to see if
      // the mouseup happens before DRAG_ENGAGE_PX of movement (= click)
      // or after (= free-draw).
      setInteraction({
        kind: "pending",
        startX: event.clientX,
        startY: event.clientY,
        snapAtPress: snapTargetRef.current
      });
    }

    function onMouseMove(event: MouseEvent): void {
      claimThisDisplay(false);
      // Over the HUD there is nothing to aim at — the bar covers
      // whatever is behind it. Freeze the highlight rather than
      // snapping to a window the user can't see under the toolbar, and
      // bail BEFORE recording the position: `lastMouseRef` is what
      // `togglePick` hit-tests from when the set empties and what Tab
      // cycles from, so letting it hold a HUD coordinate makes removing
      // the last chip snap to whatever sits behind the toolbar.
      //
      // Not gated on a pick set: the chooser bar puts a HUD on screen
      // with no picks at all, and reaching for its Record button must
      // not re-snap the selection out from under the click. Free when
      // no HUD is rendered — nothing can match the selector then.
      if (
        event.target instanceof Element &&
        event.target.closest("[data-region-hud]") !== null
      ) {
        return;
      }
      lastMouseRef.current = { x: event.clientX, y: event.clientY };
      // Crosshair tracks the cursor in every state; CSS decides whether
      // it paints (hidden during moving/resizing and in window mode).
      positionCrosshair(event.clientX, event.clientY);
      const i = interactionRef.current;
      switch (i.kind) {
        case "snap": {
          // Over a lone pick's gripper a press trims the pick; it does
          // not add the window behind the edge. Aim at the pick itself,
          // which suppresses the dashed next-pick preview (`hoverEntry`
          // skips picked windows) — otherwise arriving at a gripper
          // from outside would leave a neighbour advertised as "+".
          if (picksRef.current.length === 1 && getHandleFromTarget(event.target) !== null) {
            const only = picksRef.current[0]!;
            const cur = snapTargetRef.current;
            if (cur.kind !== "window" || cur.entry.windowId !== only.windowId) {
              const aimed: SnapTarget = { kind: "window", entry: only };
              snapTargetRef.current = aimed;
              setSnapTarget(aimed);
            }
            return;
          }
          // Live snap: recompute target from cursor, repaint rect.
          const next = snapAt(event.clientX, event.clientY);
          if (
            (next.kind === "window" &&
              snapTargetRef.current.kind === "window" &&
              snapTargetRef.current.entry.windowId === next.entry.windowId) ||
            (next.kind === "display" && snapTargetRef.current.kind === "display")
          ) {
            return; // unchanged — skip re-render
          }
          // Diagnostic — every snap-target change. Pair this with the
          // main-side `snap candidates` log to verify what the helper
          // reported vs what the renderer ended up showing.
          // eslint-disable-next-line no-console
          console.debug("[snap]", {
            cursor: { x: event.clientX, y: event.clientY },
            viewport: viewport(),
            target:
              next.kind === "window"
                ? {
                    kind: "window",
                    windowId: next.entry.windowId,
                    app: next.entry.appName,
                    rect: next.entry.rect
                  }
                : { kind: "display", rect: displaySnapRect() }
          });
          snapTargetRef.current = next;
          setSnapTarget(next);
          setSnapRect(rectForSnap(next));
          return;
        }
        case "pending": {
          // Watch for the threshold cross. Up until then the snap
          // rect stays visible — once we cross, switch to free-draw.
          // We use max-of-axes (Chebyshev) instead of Euclidean so a
          // 3px horizontal-only flick engages drag just as readily
          // as a 3px diagonal one. The previous `Math.hypot < 4`
          // gate was the main reason fast small drags felt sluggish:
          // a 3px single-axis movement read as a click-snap commit.
          const dx = event.clientX - i.startX;
          const dy = event.clientY - i.startY;
          if (!exceedsDragThreshold(dx, dy)) return;
          // Window mode never enters free-draw — the user is
          // picking a window, not a rect. Stay in pending so mouseup
          // still lands the pick; a hand wobble must not cost it,
          // since there is no competing drag gesture to protect.
          if (modeRef.current === "window") return;
          // Past the threshold this is a drag, so it is not a click,
          // so it is not a pick. Disarm before anything else — the
          // armed window must not survive into the mouseup that ends
          // the free-draw.
          pendingPickRef.current = null;
          // A free-draw replaces the selection outright, so an existing
          // pick set goes with it. Not clearing here would leave
          // `commit()` on the pick path, shipping the old windows and
          // silently discarding the rect the user just drew.
          clearPickSet();
          // Cross — start drawing. A staged discard is now a committed
          // redraw: clear the discard-pending dim so the fresh
          // rubber-band draws at full strength.
          document.body.dataset.discarding = "false";
          discardingRef.current = false;
          // Override the snap rect with a free-draw rect anchored at the
          // original mousedown.
          setRect(
            rectFromTwoPoints(
              { x: i.startX, y: i.startY },
              { x: event.clientX, y: event.clientY }
            )
          );
          setInteraction({
            kind: "drawing",
            startX: i.startX,
            startY: i.startY
          });
          return;
        }
        case "drawing": {
          setRect(
            rectFromTwoPoints(
              { x: i.startX, y: i.startY },
              { x: event.clientX, y: event.clientY }
            )
          );
          return;
        }
        case "moving": {
          const dx = event.clientX - i.startMouse.x;
          const dy = event.clientY - i.startMouse.y;
          setRect(
            clampRectToViewport(
              {
                x: i.startRect.x + dx,
                y: i.startRect.y + dy,
                w: i.startRect.w,
                h: i.startRect.h
              },
              viewport()
            )
          );
          return;
        }
        case "resizing": {
          const dx = event.clientX - i.startMouse.x;
          const dy = event.clientY - i.startMouse.y;
          setRect(applyResize(i.startRect, i.handle, dx, dy));
          return;
        }
        case "adjusting":
          return;
      }
    }

    function onMouseUp(event: MouseEvent): void {
      // The HUD owns its own clicks, on release as much as on press —
      // `onMouseDown` and `onMouseMove` both already bail here. Without
      // the guard, a press that started on the canvas and was released
      // over the toolbar was consumed as a canvas gesture: in `window`
      // mode (where travel never promotes to `drawing`) dragging onto a
      // HUD button toggled a pick for the window under the ORIGINAL
      // press while the button the user released on got no click.
      if (
        event.target instanceof Element &&
        event.target.closest("[data-region-hud]") !== null
      ) {
        pendingPickRef.current = null;
        clearDiscardPending();
        if (interactionRef.current.kind === "pending") {
          setInteraction({ kind: "snap" });
        }
        return;
      }
      const i = interactionRef.current;
      // Clear the discard-pending dim on ANY mouseup — including when
      // Esc/Enter already stepped the interaction back to snap/adjusting
      // before the button was released (the early-return below would
      // otherwise skip the clear and leave the rect dimmed).
      document.body.dataset.discarding = "false";
      if (i.kind === "snap" || i.kind === "adjusting") return;
      event.preventDefault();
      switch (i.kind) {
        case "pending": {
          // The button came up without the pointer travelling: this
          // was a click, not a drag. If a window was armed on the
          // press, that click is a pick — toggle it and stop. This is
          // the branch that makes plain click add/remove windows in
          // Quick Capture as well as in window mode.
          const armed = pendingPickRef.current;
          pendingPickRef.current = null;
          if (armed !== null) {
            discardingRef.current = false;
            togglePick(armed);
            return;
          }
          // A click that armed nothing while a set is live: keep the
          // set and stay put. Falling through would park the
          // interaction in `adjusting`, which stops mousemove from
          // tracking snap — so hovering the next window would show no
          // highlight and "click to add another" would stop reading.
          if (picksRef.current.length > 0) {
            discardingRef.current = false;
            // Back to `snap`, not left in `pending`: a lingering
            // `pending` keeps its mousedown coordinates, so the next
            // bare mousemove would measure against them and promote to
            // `drawing` with no button held.
            setInteraction({ kind: "snap" });
            return;
          }
          // Click without drag → commit (or keep) the selection into
          // adjusting. The user can refine with handles + arrow keys +
          // ↵, or hit ↵ immediately to send.
          const snap = i.snapAtPress;
          const wasDiscard = discardingRef.current;
          discardingRef.current = false;
          if (!wasDiscard && snap !== null) {
            // Snap-mode / click-outside commit: bind to the snap target.
            setSnapTarget(snap);
            setRect(rectForSnap(snap));
          }
          // Interior "keep" click (wasDiscard): rect + snapTarget were
          // never changed since the press, so there is nothing to
          // restore — fall straight through to adjusting. (This is why
          // a free-drawn rect doesn't re-expand to the full display.)
          // Clicking a window used to BE the capture. It no longer is:
          // a press over a window arms a pick, which the branch above
          // consumed, so anything reaching here missed every window and
          // `snapAtPress` is a display target. Commit is now ↵ or the
          // HUD button.
          setInteraction({ kind: "adjusting" });
          return;
        }
        case "drawing": {
          const r = rectRef.current;
          // Once we entered `drawing` the user has expressed drag
          // intent (they crossed the threshold). Don't second-guess
          // and revert to snap on a thin rect: a horizontal strip
          // (200×1) is a legitimate selection. Only reject zero-area
          // rects, which can only happen on a pathological no-move
          // mouseup that somehow reached this branch.
          if (!rectIsMeaningful(r)) {
            // Defensive — shouldn't reach here under normal use.
            setInteraction({ kind: "snap" });
            const next = snapAt(event.clientX, event.clientY);
            setSnapTarget(next);
            setRect(rectForSnap(next));
            return;
          }
          // Real free-draw rect — no longer a snap selection.
          setSnapTarget({ kind: "display" }); // semantically "no window"
          setInteraction({ kind: "adjusting" });
          return;
        }
        case "moving":
        case "resizing":
          setInteraction({ kind: "adjusting" });
          return;
      }
    }

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("mousedown", onMouseDown);
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);
    // Globally-forwarded keystrokes (main → renderer over IPC).
    // macOS sometimes withholds keyboard events from a freshly-shown
    // window until the user clicks to "engage" it. main arms a
    // globalShortcut on Esc + ↵ for the duration of the selector
    // and forwards them here, so cancel / commit work on first
    // keypress regardless of whether the renderer has caught
    // keyboard focus yet.
    const unsubKey = window.pwrsnapApi?.onSelectorKey((payload) => {
      if (payload.key === "Escape") {
        // An open popover (a device picker, the Burst card) owns Escape,
        // exactly as it would a keydown here; only an unclaimed one steps
        // the selection back. A focused window ALSO gets the press as a
        // keydown: if the popover took that first, this copy is spent; if
        // this copy took the popover, arm the de-dupe so the late keydown
        // does not reach handleEscape either.
        if (dismissForwardedEscape(ESCAPE_DEDUPE_MS)) {
          lastEscapeRef.current = performance.now();
          return;
        }
        handleEscape();
      } else if (payload.key === "Enter") {
        commit();
      }
    });
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("mousedown", onMouseDown);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      unsubKey?.();
    };
    // commit/cancel close over refs only; safe to leave deps empty.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const isAdjustable = interaction.kind === "adjusting";
  const isSnap = interaction.kind === "snap" || interaction.kind === "pending";
  const hasPicks = picks.length > 0;
  // Multi-display: picks made on the other displays. `setLive` is "a
  // pick set exists anywhere in this session"; `maskBox` is the
  // session's union box when other displays contribute to it.
  const peerCount = peerPicks.length;
  const setLive = hasPicks || peerCount > 0;
  const totalPicks = picks.length + peerCount;
  const maskBox = peerCount > 0 && sessionUnion !== null ? sessionUnion : rect;
  // Grippers on a LONE pick: its box is a real rect the user can own,
  // so it gets the adjusting handles before anything is adjusted —
  // pressing one is how "this window, but only its top-left" is done
  // without throwing the pick away and free-drawing. Drawn on the
  // on-screen part of the box (see the matching press in onMouseDown).
  // Never above one pick, where the box is a derived union.
  const lonePickGrips =
    picks.length === 1 && peerCount === 0 && isSnap
      ? intersectRectWithViewport(rect, viewport())
      : null;
  // While a window-derived rect is being resized, where the whole
  // window was: it answers "how much of it am I keeping" while the
  // dim is busy hiding the part being cut away.
  const trimSource =
    interaction.kind === "resizing" && snapTarget.kind === "window"
      ? snapTarget.entry.rawRect
      : null;
  const dimsChipPosition: { left: number; top: number } | null = {
    left: rect.x,
    top: rect.y > 30 ? rect.y - 30 : rect.y + rect.h + 6
  };

  // ---- Multi-select mask geometry -------------------------------------
  //
  // The dim mask IS the output preview. In `windows` mode there is one
  // hole per picked extent, so the undimmed pixels are exactly the
  // pixels the PNG keeps; everything else inside the union box gets the
  // alpha checker because it becomes transparent. In `rectangle` mode
  // there is one hole — the union box itself — because the whole box is
  // kept opaque.
  //
  // Drawn with an SVG <mask>, NOT an even-odd path. Even-odd cancels
  // where two subpaths overlap, so two overlapping picked windows (a
  // dialog over its parent — the exact case Tab-cycling exists for)
  // would paint their intersection as dimmed and alpha-checkered while
  // the composite keeps those pixels opaque. Masking is union-shaped:
  // black over black is still black.
  const holes: Rect[] = !setLive
    ? []
    : outputMode === "rectangle"
      ? [maskBox]
      : [...picks, ...peerPicks].map((p) => p.rawRect);
  // Hovering an un-picked window while a set is live: show where the
  // next click would land. The main rect is pinned to the union, so
  // without this there is no feedback that the click does anything.
  const hoverEntry =
    setLive &&
    isSnap &&
    snapTarget.kind === "window" &&
    !picks.some((p) => p.windowId === snapTarget.entry.windowId) &&
    !peerPicks.some((p) => p.windowId === snapTarget.entry.windowId)
      ? snapTarget.entry
      : null;
  // Frames are recomputed only when the pick set changes — this
  // component re-renders on every mousemove in `snap`, and a set can
  // hold up to MAX_SELECTOR_EXTENTS windows, each subtracted against
  // every pick in front of it.
  const pickFrames = useMemo(
    () =>
      new Map(
        picks.map((p) => [p.windowId, occludedFrame(p.rawRect, picksInFrontOf(p, picks))])
      ),
    [picks]
  );
  // The preview is clipped like a pick — unless nothing of it would be
  // left. That is exactly the window Tab reaches when it is buried under
  // a pick, and a "+" floating over another window says nothing about
  // which window the next click adds; its whole outline does.
  const hoverFrame = useMemo(() => {
    if (hoverEntry === null) return UNOCCLUDED_FRAME;
    const f = occludedFrame(hoverEntry.rawRect, picksInFrontOf(hoverEntry, picks));
    return f.hidden ? UNOCCLUDED_FRAME : f;
  }, [hoverEntry, picks]);

  // What ↵ actually does, in hint-legend words. Every ↵ legend below
  // reads this rather than hardcoding "capture" / "commit": under the
  // `record` policy ↵ starts a recording, and a legend that still said
  // "capture" would be telling the user the wrong thing about the one
  // key they are most likely to press.
  const commitVerb = primary === "record" ? "record" : primary === "burst" ? "start burst" : null;

  // The keyboard legend's "?". It sits at the end of the HUD when there is
  // one, and above where the HUD would be when there is not; the legend it
  // opens is the same either way.
  const hintToggle = (extraClass: string | null): ReactNode => (
    <button
      type="button"
      className={extraClass === null ? "region-hint-toggle" : `region-hint-toggle ${extraClass}`}
      aria-label="Keyboard shortcuts"
      aria-expanded={hintOpen}
      aria-controls="region-hint"
      aria-keyshortcuts="?"
      data-tip={hintOpen ? "Hide keyboard shortcuts" : "Keyboard shortcuts"}
      data-tip-keys="?"
      data-testid="region-hint-toggle"
      onClick={(event) => {
        setHintOpen((open) => !open);
        // Same reason as the HUD: a focused button would take the ↵
        // that is meant to capture.
        event.currentTarget.blur();
      }}
    >
      ?
    </button>
  );

  // Record mode's controls: the cursor bake and the sources, as Shutter
  // orbs or Clapperboard cells. Every one is a fixed-width box, so a long
  // device name is cut short in place and never moves the bar.
  const recordingSources = (density: "orb" | "cell"): ReactNode => {
    const cursorChip = (
      <CursorChip
        key="cursor"
        density={density}
        // A burst never bakes the pointer in: it tracks it beside the
        // stills, and each kept snap gets it as a layer that can be hidden.
        {...(commitsBurst ? { tip: "Track the pointer as a layer you can hide" } : {})}
        on={captureCursor}
        onToggle={() => setCaptureCursor((prev) => !prev)}
        testId="region-hud-cursor"
      />
    );
    const audioChips =
      sourcesOffered && audioOffered
        ? [
            <MicrophoneChip
              key="mic"
              variant={density}
              state={micState}
              why={micWhy}
              armed={sourcesArmed}
              monitor={mic}
              preference={micPreference}
              openRequest={micPickerRequest}
              onToggle={() => toggleSource("microphone")}
              onPick={(preference) => {
                setMicPreference(preference);
                saveDevice("microphoneDevice", preference);
              }}
              onOpenSettings={() => {
                void dispatch("permissions:openSystemSettings", {
                  permission: "microphone"
                });
              }}
              // Main knows a sound-settings page on macOS and Windows only.
              onOpenSoundSettings={
                soundSettingsOffered
                  ? () => {
                      void dispatch("permissions:openSoundSettings", {});
                    }
                  : undefined
              }
            />,
            <SourceChip
              key="system"
              density={density}
              source="systemAudio"
              state={sources.systemAudio ? "live" : "off"}
              // There is no renderer-reachable system-audio tap on
              // macOS — ScreenCaptureKit owns it, inside the recorder —
              // so this chip can say whether the source is armed and
              // nothing more. Drawing an idle meter next to it would be
              // a claim we cannot back.
              noMeter
              kbd="A"
              onToggle={() => toggleSource("systemAudio")}
              testId="region-hud-system-audio"
            />
          ]
        : [];
    const cameraChip = cameraOffered && commitsRecording ? (
      <CameraChip
        key={`camera-${cameraSession}`}
        variant={density}
        enabled={cameraOn}
        onToggle={setCameraOn}
        value={sources?.camera}
        preferred={cameraPreference}
        onPick={(preference) => {
          setCameraPreference(preference);
          saveDevice("cameraDevice", preference);
        }}
        onReady={(ready) => {
          cameraReadyRef.current = ready;
          setCameraReady(ready);
        }}
        onChange={(camera) => {
          setSources((previous) => {
            const { camera: _old, ...rest } = previous ?? { microphone: false, systemAudio: false };
            return camera ? { ...rest, camera } : rest;
          });
        }}
      />
    ) : null;
    // The Shutter leads with the cursor, the narrowest orb, beside the
    // shutter; the Clapperboard's slate reads like a call sheet, sources
    // first.
    return density === "orb"
      ? [cursorChip, ...audioChips, cameraChip]
      : [...audioChips, cameraChip, cursorChip];
  };

  // Hint copy varies by mode + snap target so the user always knows
  // what action is bound to click / drag / arrows.
  const hint = (() => {
    // Multi-select owns the legend while a pick set is live — the
    // single-selection keys (⇧ full-window, drag-region, arrows) either
    // don't apply to a derived union box or would silently drop the set.
    if (setLive) {
      return (
        <>
          <span>
            <kbd>click</kbd>add / remove {multiDisplay ? "window or display" : "window"}
          </span>
          {totalPicks > 1 && (
            <>
              <span className="region-hint-sep">·</span>
              <span>
                <kbd>T</kbd>
                {NEXT_OUTPUT_MODE_HINT[outputMode]}
              </span>
            </>
          )}
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>tab</kbd>next window
          </span>
          {picks.length === 1 && peerCount === 0 && (
            <>
              <span className="region-hint-sep">·</span>
              <span>
                <kbd>handles</kbd>trim
              </span>
              <span className="region-hint-sep">·</span>
              <span>
                <kbd>arrows</kbd>nudge
              </span>
            </>
          )}
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>↵</kbd>{commitVerb ?? "capture"}
          </span>
        </>
      );
    }
    if (interaction.kind === "snap" || interaction.kind === "pending") {
      // Region mode: pure rect drag. No window snap, no ⇧.
      if (mode === "region") {
        return (
          <>
            <span>
              <kbd>drag</kbd>region
            </span>
            <span className="region-hint-sep">·</span>
            <span>
              <kbd>↵</kbd>{commitVerb ?? "commit"}
            </span>
          </>
        );
      }
      // Window mode: click adds the highlighted window to the pick
      // set; ↵ (or the HUD button) captures. No drag, no ⇧ (full-window
      // is implied). Click used to commit directly — accumulating is
      // the point of the mode, and a one-window pick still commits in
      // two keystrokes.
      if (mode === "window") {
        const what =
          snapTarget.kind === "window"
            ? snapTarget.entry.appName ?? "window"
            : "—";
        return (
          <>
            <span>
              <kbd>click</kbd>add {what}
            </span>
            <span className="region-hint-sep">·</span>
            <span>
              <kbd>tab</kbd>next window
            </span>
            <span className="region-hint-sep">·</span>
            <span>
              <kbd>↵</kbd>{commitVerb ?? "capture"}
            </span>
          </>
        );
      }
      // Auto mode (Quick Capture, ⌘⇧C). Click picks the highlighted window
      // and keeps picking — the same accumulate-then-commit model as
      // window mode, because Quick Capture is the path most people
      // live in and multi-window has no reason to be locked out of it.
      // Drag still free-draws a region: the two gestures are told apart
      // on mouseup, not on press (see pickCandidateFor).
      const overWindow = snapTarget.kind === "window";
      const what = overWindow
        ? (snapTarget.entry.appName ?? "window")
        : "display";
      const isFullWindow = shiftHeld && overWindow;
      // `runInteractiveRecord` opens the RECORD picker as
      // `mode: "auto", intent: "video"`, so this copy is shared with a
      // surface where `multiSelectAllowed()` is false and a click
      // cannot pick anything — it drops into `adjusting` like it always
      // did. Derive the verb from the same capability the gesture
      // reads, or the record picker advertises a binding it lacks.
      const clickPicks = overWindow && multiSelectAllowed();
      return (
        <>
          <span>
            <kbd>click</kbd>
            {clickPicks ? (isFullWindow ? `pick full ${what}` : `pick ${what}`) : `select ${what}`}
          </span>
          {overWindow && !shiftHeld && (
            <>
              <span className="region-hint-sep">·</span>
              <span>
                <kbd>{shiftKey}</kbd>full window
              </span>
            </>
          )}
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>drag</kbd>region
          </span>
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>tab</kbd>next window
          </span>
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>↵</kbd>{commitVerb ?? "capture"}
          </span>
        </>
      );
    }
    if (isAdjustable) {
      return (
        <>
          <span>
            <kbd>↵</kbd>{commitVerb ?? "commit"}
          </span>
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>drag</kbd>redraw
          </span>
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>arrows</kbd>nudge (<kbd>{shiftKey}</kbd>×10)
          </span>
          <span className="region-hint-sep">·</span>
          <span>
            <kbd>border</kbd>move
          </span>
        </>
      );
    }
    return (
      <span>
        <kbd>release</kbd>to adjust
      </span>
    );
  })();

  return (
    <div ref={rootRef} className="region-root">
      {/* Cursor-tracking crosshair guide-lines. Positioned by direct
          DOM writes (positionCrosshair); CSS gates visibility off
          body[data-interaction] + body[data-mode]. pointer-events:none
          so the window-level listeners still see every event. */}
      <div ref={hLineRef} className="region-crosshair region-crosshair-h" data-testid="region-crosshair-h" />
      <div ref={vLineRef} className="region-crosshair region-crosshair-v" data-testid="region-crosshair-v" />
      {/* Frozen-screen snapshot — full-window background.  The
          renderer is interacting with this image, not the live
          screen.  Drawn first so the dim mask + rect sit on top.
          Sized to fill the window via inline styles to avoid waiting
          on a CSS bundle hot-reload during dev. */}
      {screenUrl !== null && rawSnapshot !== null && !rawSnapshotFallback && (
        <canvas
          ref={snapshotCanvasRef}
          data-testid="region-snapshot-canvas"
          aria-hidden="true"
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            pointerEvents: "none",
            zIndex: 0,
            userSelect: "none"
          }}
        />
      )}
      {screenUrl !== null && (rawSnapshot === null || rawSnapshotFallback) && (
        <img
          src={screenUrl}
          alt=""
          draggable={false}
          // Ack to main once the frozen snapshot has loaded/decoded.
          // Main gates `win.show()` on this so the selector window is
          // never revealed as an empty transparent overlay (which would
          // flash the live screen behind it). Fires while the window is
          // still hidden — onLoad doesn't require a visible paint.
          onLoad={() => {
            decodedScreenUrlRef.current = screenUrl;
            window.pwrsnapApi?.notifySelectorSnapshotPainted({
              screenUrl,
              transport: "img",
              decodeMs: performance.now() - snapshotLoadStartedAtRef.current,
              mainToRendererBytes: 0,
              canvasUploadBytes: 0
            });
            const request = presentationRequestRef.current;
            if (request?.screenUrl === screenUrl) {
              tryStartPresentationAckRef.current(request);
            }
          }}
          style={{
            position: "fixed",
            inset: 0,
            width: "100%",
            height: "100%",
            objectFit: "fill",
            // Critical: don't intercept mouse events. The selector's
            // window-level keydown / mousedown listeners need to see
            // every event regardless of where in the window the
            // cursor is.
            pointerEvents: "none",
            // Safety: place behind the dim quadrants + rect overlay.
            // (region-dim sits above this in DOM order; z-index 0
            // here pins it as the floor.)
            zIndex: 0,
            userSelect: "none"
          }}
        />
      )}
      {/* Dim mask. Two implementations, one job — everything outside
          the selection is dimmed, and the undimmed pixels are exactly
          what gets captured.

          Single selection: four quadrant divs around the rect (cheap,
          and what has shipped since Phase 1.10).

          Multi-select: an SVG <mask>, because a pick set has disjoint
          holes and quadrants cannot express those. The mask is sized in
          CSS (inset:0, width/height 100%) rather than from a measured
          viewport, so a window resize — main calls setBounds on
          `display-metrics-changed`, which on macOS includes a menu-bar
          show/hide — cannot leave an undimmed strip along an edge. */}
      {setLive ? (
        <svg className="region-mask" aria-hidden>
          <defs>
            {/* Transparency checker. The renderer's own alpha checkers
                (editor.css / library.css) use 7%; this one is lighter-
                weight on purpose — it sits over a dimmed screenshot,
                not over a panel background. Tones come from region.css
                so every color in this surface stays in the stylesheet. */}
            <pattern
              id="region-alpha-checker"
              width="12"
              height="12"
              patternUnits="userSpaceOnUse"
            >
              <rect className="region-mask__checker-a" width="12" height="12" />
              <rect className="region-mask__checker-b" width="6" height="6" />
              <rect className="region-mask__checker-b" x="6" y="6" width="6" height="6" />
            </pattern>
            {/* White keeps, black cuts. Overlapping holes just stay
                black, which is the whole reason this is a mask and not
                an even-odd path. */}
            <mask id="region-mask-holes" maskUnits="userSpaceOnUse">
              <rect x="0" y="0" width="100%" height="100%" fill="white" />
              {holes.map((h, idx) => (
                <rect
                  key={idx}
                  x={h.x}
                  y={h.y}
                  width={Math.max(0, h.w)}
                  height={Math.max(0, h.h)}
                  fill="black"
                />
              ))}
            </mask>
          </defs>
          <rect
            className="region-mask__dim"
            x="0"
            y="0"
            width="100%"
            height="100%"
            mask="url(#region-mask-holes)"
          />
          {outputMode === "windows" && (
            <rect
              className="region-mask__alpha"
              x={maskBox.x}
              y={maskBox.y}
              width={Math.max(0, maskBox.w)}
              height={Math.max(0, maskBox.h)}
              fill="url(#region-alpha-checker)"
              mask="url(#region-mask-holes)"
            />
          )}
        </svg>
      ) : (
        <>
          <div
            className="region-dim"
            style={{ left: 0, top: 0, right: 0, height: Math.max(0, rect.y) }}
          />
          <div
            className="region-dim"
            style={{ left: 0, top: rect.y, width: Math.max(0, rect.x), height: rect.h }}
          />
          <div
            className="region-dim"
            style={{
              left: rect.x + rect.w,
              top: rect.y,
              right: 0,
              height: rect.h
            }}
          />
          <div
            className="region-dim"
            style={{ left: 0, top: rect.y + rect.h, right: 0, bottom: 0 }}
          />
        </>
      )}

      {/* Per-pick outline + ordinal badge. The ordinal is the chip
          order in the HUD, so a user can tell which chip drops which
          window before clicking it. A pick's frame is clipped where a
          picked window in front of it covers it — see `picksInFrontOf`. */}
      {picks.map((p, idx) => (
        <WindowFrame
          key={p.windowId}
          entry={p}
          frame={pickFrames.get(p.windowId) ?? UNOCCLUDED_FRAME}
          className="region-pick"
          testId="region-pick"
          badgeClassName="region-pick__badge"
          badge={idx + 1}
        />
      ))}

      {/* Multi-display: windows and displays picked on the OTHER
          displays, where they reach onto this one. Not clickable here —
          a straddling window is unpicked by clicking it, which main
          routes to the display that picked it. */}
      {peerPicks.map((p) => (
        <WindowFrame
          key={`peer-${p.windowId}`}
          entry={p}
          frame={UNOCCLUDED_FRAME}
          className="region-pick region-pick--peer"
          testId="region-pick-peer"
          badgeClassName="region-pick__badge"
          badge="↔"
        />
      ))}

      {/* Next-click preview while a set is live. Clipped the same way
          (see `hoverFrame`): a dashed edge running across a window
          already in the set reads as that window being split. */}
      {hoverEntry !== null && (
        <WindowFrame
          entry={hoverEntry}
          frame={hoverFrame}
          className="region-pick-hover"
          badgeClassName="region-pick__badge region-pick__badge--add"
          badge="+"
        />
      )}

      {trimSource !== null && (
        <div
          className="region-trim-ghost"
          data-testid="region-trim-ghost"
          style={{
            left: trimSource.x,
            top: trimSource.y,
            width: trimSource.w,
            height: trimSource.h
          }}
        />
      )}

      {/* A lone pick's grippers. Same handles, same data-handle hook as
          the adjusting rect below, so a press resolves through the one
          getHandleFromTarget and the drag is an ordinary resize. */}
      {lonePickGrips !== null && (
        <div
          className="region-pick-grips"
          data-testid="region-pick-grips"
          style={{
            left: lonePickGrips.x,
            top: lonePickGrips.y,
            width: lonePickGrips.w,
            height: lonePickGrips.h
          }}
        >
          {ALL_HANDLES.map((h) => (
            <span key={h} className={`region-handle ${h}`} data-handle={h} />
          ))}
        </div>
      )}

      {/* The selection frame. Skipped at exactly one pick: the union
          box and that pick's box are the same rectangle, and drawing
          both puts a dashed border under a solid one. The pick box wins
          because it carries the ordinal badge. */}
      {!(hasPicks && picks.length === 1 && peerCount === 0) && !(!hasPicks && peerCount > 0) && (
      <div
        className={
          "region-rect" +
          (isAdjustable ? " region-rect--adjustable" : "") +
          // With a pick set live the rect is the derived union box, not
          // a snap target — never style it as one, or a two-window pick
          // reads as a single-window snap.
          (setLive
            ? ` region-rect--union region-rect--union-${outputMode}`
            : isSnap
              ? ` region-rect--snap-${snapTarget.kind}`
              : "")
        }
        data-testid="region-rect"
        style={{ left: maskBox.x, top: maskBox.y, width: maskBox.w, height: maskBox.h }}
      >
        {isAdjustable && (
          <>
            <div className="region-rect-interior" data-interior="true" />
            {/* Border move-bands: dragging an edge moves the selection
                (interior drag redraws instead). Resize handles sit on
                top (z-index) and win where they overlap. */}
            <div className="region-move-band top" data-move="top" />
            <div className="region-move-band right" data-move="right" />
            <div className="region-move-band bottom" data-move="bottom" />
            <div className="region-move-band left" data-move="left" />
            {ALL_HANDLES.map((h) => (
              <span key={h} className={`region-handle ${h}`} data-handle={h} />
            ))}
          </>
        )}
      </div>
      )}

      {dimsChipPosition !== null && (
        <div
          className="region-dims-chip"
          data-intent={intent}
          style={{
            left: dimsChipPosition.left,
            top: dimsChipPosition.top,
            ...(intent === "video"
              ? {
                  background: "rgba(239, 68, 68, 0.95)",
                  color: "#fff",
                  borderColor: "rgba(255, 255, 255, 0.25)"
                }
              : {})
          }}
        >
          {intent === "video" && (
            <span
              aria-hidden
              style={{
                display: "inline-block",
                width: 8,
                height: 8,
                borderRadius: 999,
                background: "#fff",
                marginRight: 6,
                verticalAlign: "middle",
                animation: "ps-rec-pulse 1.2s ease-in-out infinite"
              }}
            />
          )}
          {intent === "video" && <strong style={{ marginRight: 6 }}>RECORD</strong>}
          {setLive && !hasPicks ? (
            <>
              {totalPicks} picked on other displays · click to add
            </>
          ) : hasPicks ? (
            <>
              {totalPicks}{" "}
              {multiDisplay
                ? totalPicks === 1 ? "pick" : "picks"
                : totalPicks === 1 ? "window" : "windows"}{" "}
              ·{" "}
              {Math.round(maskBox.w)} × {Math.round(maskBox.h)}
            </>
          ) : isSnap && snapTarget.kind === "window" ? (
            <>
              {snapTarget.entry.appName ?? "Window"} · {Math.round(rect.w)} × {Math.round(rect.h)}
            </>
          ) : isSnap && snapTarget.kind === "display" ? (
            <>
              Display · {Math.round(rect.w)} × {Math.round(rect.h)}
            </>
          ) : trimSource !== null ? (
            <>
              {Math.round(rect.w)} × {Math.round(rect.h)}
              <span className="region-dims-chip__of">
                of {Math.round(trimSource.w)} × {Math.round(trimSource.h)}
              </span>
            </>
          ) : (
            <>
              {Math.round(rect.w)} × {Math.round(rect.h)}
            </>
          )}
        </div>
      )}

      {/* The HUD. The one part of the overlay that takes its own clicks
          (see the [data-region-hud] guard in onMouseDown) — everything
          else is a canvas gesture.

          Two reasons it exists: a pick set (chips + output shape), and
          the Snap-vs-Record chooser once a selection is latched. With
          neither, single-selection capture paints exactly what it always
          did — no bar at all. */}
      {/* One bottom-centred column holding the HUD and the keyboard
          legend, in that visual order (the legend carries `order: -1`;
          it comes second in the DOM so the HUD keeps first tab stop).

          Before this wrapper each was independently `position: fixed`
          and the legend was lifted clear of the HUD by a hardcoded
          `bottom: 82px`, re-derived from three separate body data-
          attributes. That number is one HUD row tall — so the moment
          the HUD wrapped to two rows it sat on top of the legend, and
          nothing in CSS could detect the wrap. Stacking them in a flex
          column makes the spacing fall out of layout instead. */}
      <div className="region-controls">
        {showHud && (
        <div
          className={
            setLive
              ? `region-hud region-hud--${hudStyle}`
              : `region-hud region-hud--${hudStyle} region-hud--chooser-only`
          }
          ref={hudRef}
          data-hud-style={hudStyle}
          data-mode={commitsRecording ? "record" : commitsBurst ? "burst" : "snap"}
          // Clapperboard: room for the slate is kept below the bar while
          // the chooser is up, so the slate drops into it (region.css).
          data-chooser={recordOffered}
          data-region-hud
          data-testid="region-hud"
          // A HUD press deliberately skips preventDefault so the button
          // takes focus and its onClick fires. But a focused <button>
          // is then activated by Space, and the window-level Space
          // handler only preventDefaults while `adjusting` — a pick set
          // parks the interaction in `snap`. Left alone, Space on the
          // focused shutter submits the capture, which is bound nowhere
          // in the hint bar. Drop focus once the click is done.
          onClick={(e) => {
            // `e.target` is the DEEPEST node — an orb's <span>, or the
            // shutter's <i> — and blur() on a non-focusable node is a
            // no-op, so the <button> kept focus.
            if (e.target instanceof Element) e.target.closest("button")?.blur();
          }}
        >
          {/* The Clapperboard's slate stripe: Record mode, at a glance. */}
          {hudStyle === "clapperboard" && commitsRecording && (
            <div className="region-hud__clap" aria-hidden="true" />
          )}
          <div className="region-hud__bar">
          {/* Output shape. Hidden at one pick, where the union box is
              the extent and both modes produce identical pixels. */}
          {totalPicks > 1 && (
            <div className="region-hud__seg" role="group" aria-label="Output shape">
              <button
                type="button"
                className="region-hud__seg-btn"
                data-active={outputMode === "windows"}
                data-testid="region-hud-mode-windows"
                aria-pressed={outputMode === "windows"}
                aria-label="Windows"
                data-tip="Windows only"
                data-tip-detail="The gaps between the picked windows become transparent"
                data-tip-keys="T"
                onClick={() => setOutputMode("windows")}
              >
                <HudGlyph kind="windows" />
              </button>
              <button
                type="button"
                className="region-hud__seg-btn"
                data-active={outputMode === "rectangle"}
                data-testid="region-hud-mode-rectangle"
                aria-pressed={outputMode === "rectangle"}
                aria-label="Rectangle"
                data-tip="Bounding box"
                data-tip-detail="Keep everything between the windows too"
                data-tip-keys="T"
                onClick={() => setOutputMode("rectangle")}
              >
                <HudGlyph kind="rectangle" />
              </button>
              <button
                type="button"
                className="region-hud__seg-btn"
                data-active={outputMode === "set"}
                data-testid="region-hud-mode-set"
                aria-pressed={outputMode === "set"}
                aria-label="Separate"
                data-tip="Separate images"
                data-tip-detail="One capture per picked window or display"
                data-tip-keys="T"
                onClick={() => setOutputMode("set")}
              >
                <HudGlyph kind="set" />
              </button>
            </div>
          )}
          {hasPicks && (
            // Two picks fit with their names. From three the chips drop to
            // their numbers — the same numbers the badges on the windows
            // carry — so the bar stays one width-bounded row however many
            // windows are picked. The app name is in each chip's tooltip
            // and accessible name. A count rule, not a measured fit, so
            // the bar never flips between the two shapes as a name changes.
            <div
              className="region-hud__chips"
              data-compact={picks.length > COMPACT_PICK_CHIPS_FROM - 1}
            >
              {picks.map((p, idx) => (
                <button
                  key={p.windowId}
                  type="button"
                  className="region-hud__chip"
                  data-testid="region-hud-chip"
                  aria-label={`Remove ${p.appName ?? "window"}`}
                  data-tip={`Remove ${p.appName ?? "window"}`}
                  onClick={() => togglePick(p)}
                >
                  <span className="region-hud__chip-n">{idx + 1}</span>
                  <span className="region-hud__chip-name">{p.appName ?? "Window"}</span>
                  <span className="region-hud__chip-x" aria-hidden>
                    ×
                  </span>
                </button>
              ))}
            </div>
          )}
          {peerCount > 0 && (
            <span className="region-hud__chip region-hud__chip--peer" data-testid="region-hud-peer-chip">
              <span className="region-hud__chip-name">
                +{peerCount} on {peerCount === 1 ? "another display" : "other displays"}
              </span>
            </span>
          )}
          {/* Snap or Record. Choosing is not committing: ↵ (or the
              shutter) commits whichever is chosen, and Record mode is
              what brings the sources out. Record stays in the control at
              2+ picks, refused, rather than vanishing: the user just saw
              it offered, and a control that disappears explains nothing. */}
          {recordOffered && (
            // The Shutter names its glyphs underneath (design: "PwrSnap
            // Burst Rate Limit.html", L2) — in the demo that prompted it
            // nobody could tell the three apart. In the Clapperboard the
            // buttons already say SNAP / BURST / REC, so this wrapper is
            // `display: contents` there and the caption is not drawn.
            <div className="region-hud__modecol">
            <div
              className="region-hud__mode"
              role="group"
              aria-label={burstShown ? "Snap, burst or record" : "Snap or record"}
              data-mode={primary}
              data-burst={burstShown}
            >
              <button
                type="button"
                className="region-hud__mode-btn"
                data-testid="region-hud-mode-snap"
                aria-pressed={primary === "snap"}
                aria-label="Snap"
                data-tip="Snap"
                data-tip-detail="One still image of the selection"
                data-tip-keys="S"
                onClick={() => chooseTerminal("snap")}
              >
                {hudStyle === "shutter" ? <HudGlyph kind="still" /> : "SNAP"}
              </button>
              {burstShown && (
                // Its own component: the button plus the card a resting
                // pointer opens (rate and limit), which stands in for the
                // tooltip. See BurstModeButton.tsx.
                <BurstModeButton
                  pressed={primary === "burst"}
                  usable={burstUsable}
                  options={burstOptions}
                  onChoose={() => chooseTerminal("burst")}
                  onSet={setBurstFromCard}
                >
                  {hudStyle === "shutter" ? <HudGlyph kind="burst" /> : "BURST"}
                </BurstModeButton>
              )}
              <button
                type="button"
                className="region-hud__mode-btn region-hud__mode-btn--rec"
                data-testid="region-hud-mode-record"
                aria-pressed={primary === "record"}
                aria-disabled={!recordUsable}
                aria-label={recordUsable ? "Record" : "Record unavailable"}
                data-tip={recordUsable ? "Record" : "Record unavailable"}
                {...(recordUsable
                  ? {
                      "data-tip-keys": "R",
                      "data-tip-detail": "A video of the selection, with optional microphone, system audio and camera"
                    }
                  : {
                      "data-tip-detail":
                        "A recording is one rectangle. Remove picks or drag a region."
                    })}
                onClick={() => chooseTerminal("record")}
              >
                {hudStyle === "shutter" ? (
                  <HudGlyph kind="rec" />
                ) : (
                  <>
                    <i aria-hidden="true" />
                    REC
                  </>
                )}
              </button>
            </div>
            {hudStyle === "shutter" && (
              <ModeCaption primary={primary} burstShown={burstShown} options={burstOptions} />
            )}
            </div>
          )}
          {hudStyle === "clapperboard" && <span className="region-hud__fill" />}
          {/* The commit. Whatever ↵ commits, so the pre-chooser bar
              (`primary === "snap"`, no Record offered) still captures. */}
          <button
            type="button"
            className={hudStyle === "shutter" ? "region-hud__shutter" : "region-hud__go"}
            data-testid="region-hud-capture"
            data-action={primary}
            disabled={commitsRecording && !cameraReady}
            aria-label={
              commitsRecording ? "Record (Return)" : commitsBurst ? "Start burst (Return)" : "Capture (Return)"
            }
            {...(hudStyle === "shutter"
              ? {
                  "data-tip": commitsRecording ? "Record" : commitsBurst ? "Start burst" : "Capture",
                  ...(commitsBurst
                    ? { "data-tip-detail": burstPlanSummary(burstOptions.fps, burstOptions.limitSeconds) }
                    : {}),
                  "data-tip-keys": "↵"
                }
              : {})}
            onClick={() => commit(primary)}
          >
            {hudStyle === "shutter" ? (
              <i aria-hidden="true" />
            ) : (
              <>
                <CommitLabel action={commitsRecording ? "record" : commitsBurst ? "burst" : "snap"} />
                <kbd>↵</kbd>
              </>
            )}
          </button>
          {hudStyle === "shutter" && recordingControls && (
            <div
              className="region-hud__wing"
              role="group"
              aria-label={commitsBurst ? "Burst options" : "Recording sources"}
            >
              {recordingSources("orb")}
            </div>
          )}
          {hintToggle("region-hud__help")}
          </div>
          {hudStyle === "clapperboard" && recordingControls && (
            <div
              className="region-hud__slate"
              role="group"
              aria-label={commitsBurst ? "Burst options" : "Recording sources"}
            >
              {recordingSources("cell")}
            </div>
          )}
        </div>
      )}

        {/* `data-region-hud`: a press on the "?" is the row's, not a
            canvas gesture (see the guard in onMouseDown). */}
        <div className="region-hint-row" data-region-hud>
        {!showHud && hintToggle(null)}
        <div className="region-hint" id="region-hint" hidden={!hintOpen}>
        {intent === "video" && (
          <>
            <span>
              <kbd>click / drag</kbd>start recording
            </span>
            <span className="region-hint-sep">·</span>
            <span>
              <kbd>C</kbd>cursor: {captureCursor ? "on" : "off"}
            </span>
            <span className="region-hint-sep">·</span>
            {sourceKeysBound() && (
              <>
                <span>
                  <kbd>M</kbd>mic: {sources?.microphone ? "on" : "off"}
                </span>
                <span className="region-hint-sep">·</span>
                <span>
                  <kbd>A</kbd>system audio: {sources?.systemAudio ? "on" : "off"}
                </span>
                <span className="region-hint-sep">·</span>
              </>
            )}
            {cameraKeyBound() && (
              <>
                <span>
                  <kbd>K</kbd>camera: {cameraOn ? "on" : "off"}
                </span>
                <span className="region-hint-sep">·</span>
              </>
            )}
          </>
        )}
        {hint}
        {/* Chooser keys. Live from the first frame — including in live
            snap, where the mouse cannot be used to choose (reaching for
            a button moves the selection) and the keyboard is the whole
            affordance. R and S switch modes; ↵ commits. `R` goes dead at
            2+ picks; the legend says so rather than disappearing. */}
        {recordOffered && (
          <>
            <span className="region-hint-sep">·</span>
            {primary !== "snap" && (
              <span>
                <kbd>S</kbd>switch to snap
              </span>
            )}
            {burstShown && primary !== "burst" && (
              <>
                {primary !== "snap" && <span className="region-hint-sep">·</span>}
                <span data-testid="region-hint-burst" data-available={burstUsable}>
                  <kbd>B</kbd>
                  {burstUsable ? "burst" : "burst (one rectangle only)"}
                </span>
              </>
            )}
            {primary !== "record" && (
              <>
                {(primary !== "snap" || burstShown) && <span className="region-hint-sep">·</span>}
                <span data-testid="region-hint-record" data-available={recordUsable}>
                  <kbd>R</kbd>
                  {recordUsable ? "switch to record" : "record (one rectangle only)"}
                </span>
              </>
            )}
            {primary === "burst" && <BurstHint captureCursor={captureCursor} options={burstOptions} />}
            {primary === "record" && (
              <>
                <span className="region-hint-sep">·</span>
                <span>
                  <kbd>C</kbd>rec cursor: {captureCursor ? "on" : "off"}
                </span>
                {sourceKeysBound() && (
                  <>
                    <span className="region-hint-sep">·</span>
                    <span>
                      <kbd>M</kbd>mic: {sources?.microphone ? "on" : "off"}
                    </span>
                    <span className="region-hint-sep">·</span>
                    <span>
                      <kbd>A</kbd>system audio: {sources?.systemAudio ? "on" : "off"}
                    </span>
                  </>
                )}
                {cameraKeyBound() && (
                  <>
                    <span className="region-hint-sep">·</span>
                    <span>
                      <kbd>K</kbd>camera: {cameraOn ? "on" : "off"}
                    </span>
                  </>
                )}
              </>
            )}
          </>
        )}
        <span className="region-hint-sep">·</span>
        <span>
          {/* Single source of the Esc affordance. Mirrors handleEscape,
              which checks the PICK SET FIRST — `togglePick` parks the
              interaction in `snap` while picks are live, so reading
              `interaction.kind` alone said "cancel" for a state Esc
              actually steps back from. */}
          <kbd>esc</kbd>
          {interaction.kind === "snap" && !setLive ? "cancel" : "back"}
        </span>
        </div>
        </div>
      </div>
      <style>{`@keyframes ps-rec-pulse {
        0% { opacity: 1; }
        50% { opacity: 0.4; }
        100% { opacity: 1; }
      }`}</style>
    </div>
  );
}

/** From this many picks the HUD's window chips show only their numbers. */
const COMPACT_PICK_CHIPS_FROM = 3;

/** The HUD's own icons: the mode rocker and the output shape. */
function HudGlyph({
  kind
}: {
  readonly kind: "still" | "burst" | "rec" | "windows" | "rectangle" | "set";
}): ReactNode {
  const common = {
    width: 15,
    height: 15,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
    "aria-hidden": true
  };
  switch (kind) {
    case "still":
      return (
        <svg {...common}>
          <path d="M2.2 5.4a1.4 1.4 0 0 1 1.4-1.4h1.6l1.2-1.6h3.2L10.8 4h1.6a1.4 1.4 0 0 1 1.4 1.4v6.2a1.4 1.4 0 0 1-1.4 1.4H3.6a1.4 1.4 0 0 1-1.4-1.4z" />
          <circle cx="8" cy="8.4" r="2.4" />
        </svg>
      );
    case "burst":
      // Three stacked frames: a run of stills.
      return (
        <svg {...common}>
          <rect x="1.6" y="5.4" width="8.6" height="7" rx="1.2" />
          <path d="M4.4 3.4h7.4a1.2 1.2 0 0 1 1.2 1.2v5.8" />
          <path d="M7 1.6h6.2a1.2 1.2 0 0 1 1.2 1.2v5" />
        </svg>
      );
    case "rec":
      return (
        <svg {...common}>
          <rect x="1.4" y="4" width="9.2" height="8" rx="2" />
          <path d="M10.6 7.6l4-2.2v5.2l-4-2.2z" />
        </svg>
      );
    case "windows":
      return (
        <svg {...common}>
          <rect x="1.6" y="2.6" width="7" height="5.6" rx="1.2" />
          <rect x="7.4" y="7.8" width="7" height="5.6" rx="1.2" />
        </svg>
      );
    case "rectangle":
      return (
        <svg {...common}>
          <rect x="1.6" y="2.6" width="12.8" height="10.8" rx="1.4" strokeDasharray="2.2 1.8" />
          <rect x="3.6" y="4.6" width="4.4" height="3.4" rx="0.8" />
          <rect x="8" y="8" width="4.4" height="3.4" rx="0.8" />
        </svg>
      );
    case "set":
      // Two separate frames, apart: no shared box.
      return (
        <svg {...common}>
          <rect x="1.2" y="2.2" width="6" height="5" rx="1.1" />
          <rect x="8.8" y="8.8" width="6" height="5" rx="1.1" />
          <path d="M5.2 10.6h-2.4M12.6 5.4h-2.4" strokeDasharray="0.1 2" />
        </svg>
      );
  }
}
