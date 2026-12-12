// Type declarations for the preload-exposed `window.pwrsnapApi`.
//
// Keep in sync with apps/desktop/src/preload/index.ts. Renderer code
// should call through `lib/pwrsnap.ts` (Phase 1.4 helper) rather than
// using `window.pwrsnapApi.dispatch` directly — the helper provides
// typed Req<C> / Res<C> inference per command name.

import type {
  BurstDragPayload,
  CartDragPayload,
  CommandName,
  PerfMarkPayload,
  RenderPreset,
  Req,
  Res,
  PwrSnapError,
  Result,
  ShortcutPlatform,
  VideoPreset,
  WindowControlAction,
  WindowFrameState
} from "@pwrsnap/shared";

export type WindowSnapEntry = {
  windowId: number;
  pid: number;
  bundleId: string | null;
  appName: string | null;
  title: string | null;
  /** True when the candidate belongs to this PwrSnap process.
   *  Diagnostic only; normal PwrSnap windows are snappable. */
  ownedByUs: boolean;
  /** Z-order; 0 = frontmost. Walked ascending in the renderer's
   *  hit-test (first raw-bounds match = topmost-at-cursor). */
  zIndex: number;
  /** Visible-region bounding box (snap highlight rect). */
  rect: { x: number; y: number; w: number; h: number };
  /** Raw bounds — used for hit-testing in z-order. */
  rawRect: { x: number; y: number; w: number; h: number };
};

/** Main → selector renderer in a multi-display session; rects are in the
 *  receiver's window-local logical px. */
export type SelectorPeerPicks = {
  screenUrl: string;
  picks: { id: number; rect: { x: number; y: number; w: number; h: number } }[];
  union: { x: number; y: number; w: number; h: number } | null;
  total: number;
  outputMode: "windows" | "rectangle" | "set";
  displayWidth: number;
  drop?: number[];
  dropAll?: true;
};

/** Main → selector renderer in a multi-display session: whether this
 *  display's selector holds the Snap / Burst / Record chooser. */
export type SelectorChooserGrant =
  | { screenUrl: string; held: true; state?: import("@pwrsnap/shared").SelectorChooserState }
  | { screenUrl: string; held: false };

export type SelectorRawSnapshotDescriptor = {
  id: string;
  transport: "raw-rgba";
  version: 1;
  width: number;
  height: number;
  stride: number;
  pixelFormat: 1;
  byteLength: number;
};

declare global {
  interface Window {
    pwrsnapApi?: {
      platform: ShortcutPlatform;
      versions: { chrome: string; electron: string; node: string };
      /** Electron 32+ replacement for the removed File.path extension. */
      getPathForFile(file: File): string;
      dispatch<C extends CommandName>(
        name: C,
        req: Req<C>
      ): Promise<Result<Res<C>, PwrSnapError>>;
      on(channel: string, handler: (payload: unknown) => void): () => void;
      submitRegion(payload: {
        ok: boolean;
        rect?: { x: number; y: number; w: number; h: number };
        displayId?: number;
        snappedWindowId?: number;
        fullWindow?: boolean;
        /** Terminal action. Present ONLY for `"record"` / `"burst"`; a
         *  snap commit ships the pre-chooser payload and main reads a
         *  missing `action` as `"snap"`. */
        action?: "snap" | "record" | "burst";
        captureCursor?: boolean;
        /** Recording-only: the audio sources armed on the selector's
         *  source chips. Omitted for image captures and for shows that
         *  never offered the chips. */
        sources?: import("@pwrsnap/shared").RecordingCapabilities;
  cameraOffered?: boolean;
        /** Multi-window pick — one entry per picked window extent, in
         *  the same global logical-px space as `rect`. `rect` is always
         *  their union bounding box. */
        extents?: { x: number; y: number; w: number; h: number }[];
        /** `"windows"` keeps only the pixels inside `extents` and makes
         *  the rest of the union box transparent; `"rectangle"` keeps
         *  the whole box opaque; `"set"` saves one capture per extent. */
        outputMode?: "windows" | "rectangle" | "set";
        /** The window id behind each extent (negative = this whole
         *  display). Multi-display sessions and `"set"` commits. */
        extentIds?: number[];
        /** Multi-display session: fold in the other displays' picks. */
        mergePeers?: boolean;
      }): void;
      reportSelectorPicks(payload: {
        screenUrl: string;
        picks: { id: number; rect: { x: number; y: number; w: number; h: number } }[];
        outputMode: "windows" | "rectangle" | "set";
        unpick?: number[];
        clearAll?: boolean;
      }): void;
      onSelectorPeerPicks(handler: (payload: SelectorPeerPicks) => void): () => void;
      requestSelectorFocus(payload: { screenUrl: string }): void;
      onSelectorChooser(handler: (payload: SelectorChooserGrant) => void): () => void;
      reportSelectorChooserReleased(payload: {
        screenUrl: string;
        state: import("@pwrsnap/shared").SelectorChooserState;
      }): void;
      notifySelectorSnapshotPainted(payload: {
        screenUrl: string;
        transport: "img" | "raw-rgba";
        decodeMs: number;
        mainToRendererBytes: number;
        canvasUploadBytes: number;
        readRoundTripMs?: number;
        canvasUploadMs?: number;
      }): void;
      readSelectorSnapshot(id: string): Promise<
        | {
            ok: true;
            header: Omit<SelectorRawSnapshotDescriptor, "id" | "transport">;
            data: Uint8Array;
          }
        | { ok: false; code: string }
      >;
      notifySelectorPresented(payload: {
        invocationId: string;
        generation: number;
        screenUrl: string;
        snapshotWaitMs?: number;
        firstFrameWaitMs?: number;
        secondFrameWaitMs?: number;
        rendererTotalMs?: number;
        firstTimerWaitMs?: number;
        secondTimerWaitMs?: number;
        firstTimerFired?: number;
        secondTimerFired?: number;
        hiddenAtFrames?: number;
        hiddenAtAck?: number;
      }): void;
      onSelectorPresentationRequest(
        handler: (payload: {
          invocationId: string;
          generation: number;
          screenUrl: string;
        }) => void
      ): () => void;
      onWindowListSnapshot(
        handler: (payload: {
          windows: WindowSnapEntry[];
          displayBounds: { width: number; height: number };
          cursor?: { x: number; y: number };
        }) => void
      ): () => void;
      onSelectorLivenessPing(handler: (payload: { token: string }) => void): () => void;
      answerSelectorLiveness(payload: { token: string; screenUrl: string }): void;
      onSelectorKey(handler: (payload: { key: string }) => void): () => void;
      onSelectorMode(
        handler: (payload: {
          mode: "auto" | "region" | "window";
          screenUrl?: string;
          snapshot?: SelectorRawSnapshotDescriptor;
          intent?: "snap" | "video";
          cursor?: boolean;
          /** Per-show seed for the source chips, from
           *  `settings.recording.includeMicrophone` /
           *  `.includeSystemAudio`. Absent on a show that offers no
           *  recording, which is also what leaves the chips hidden. */
          sources?: import("@pwrsnap/shared").RecordingCapabilities;
  cameraOffered?: boolean;
          /** True when this backend can take a burst (macOS today):
           *  the chooser then offers Burst next to Snap and Record. */
          burstOffered?: boolean;
          /** Per-show seed for the burst rate and limit controls, from
           *  `settings.recording.burstFps` / `.burstLimitSeconds`. Absent
           *  = `BURST_OPTIONS_DEFAULT`. */
          burst?: import("@pwrsnap/shared").BurstOptions;
          /** The saved microphone and camera, from
           *  `settings.recording.microphoneDevice` / `.cameraDevice`. */
          devices?: import("@pwrsnap/shared").RecordingDeviceDefaults;
          invocationId?: string;
          generation?: number;
          /** Snap-vs-Record policy for this show, from
           *  `settings.recording.quickCaptureAction`. `undefined` = "ask". */
          quickCaptureAction?: "ask" | "snap" | "record";
          /** HUD style for this show, from `settings.recording.selectorHud`.
           *  `undefined` = "shutter". */
          hudStyle?: import("@pwrsnap/shared").SelectorHudStyle;
          /** True when every display has a selector this show. */
          multiDisplay?: boolean;
          /** Multi-display only: whether this display starts holding the
           *  chooser. Absent = held, as a lone selector always does. */
          chooserHeld?: boolean;
        }) => void
      ): () => void;
      requestTrayResize(payload: { width: number; height: number }): void;
      requestFloatOverResize(payload: {
        width: number;
        height: number;
        mode?: "toast" | "dock";
        /** Dock only, while the hover peek makes the window taller than
         *  the tabs: where the stack sits inside it, CSS px. */
        stackTop?: number;
        stackHeight?: number;
      }): void;
      /** Drive a drag of the float-over's screen-edge dock. */
      requestFloatOverDockDrag(phase: "start" | "move" | "end"): void;
      /** Tell main whether the pointer is over a see-through part of the
       *  float-over window, so clicks there reach the app behind it. */
      setFloatOverPassThrough(
        through: boolean,
        solid?: ReadonlyArray<{ x: number; y: number; width: number; height: number }>
      ): void;
      /** Acknowledge a `floatOverDockResizeSync` frame barrier once the
       *  requested animation frames have fired. */
      ackFloatOverDockResize(token: number): void;
      /** Ask main to send the current float-over state on
       *  `floatOverState`. Call only after subscribing to that channel. */
      requestFloatOverState(): void;
      /** Current page zoom factor (`webFrame.getZoomFactor()`), for
       *  turning a DIP ceiling into a CSS-pixel one. Read fresh per
       *  call — session zoom changes without a reload. */
      getZoomFactor(): number;
      requestRecordingControllerResize(payload: { width?: number; height: number }): void;
      getAppMenuModel(): Promise<Array<{ index: number; label: string }>>;
      popupAppMenu(payload: { index: number; x: number; y: number }): void;
      /** Linux painted caption buttons: run one window-control action.
       *  Resolves with nothing — the button redraws from the frame-state
       *  pushes on `EVENT_CHANNELS.windowFrameState`, never from its click. */
      runWindowControl(action: WindowControlAction): Promise<void>;
      /** This window's maximize state right now, or `null` if the window is
       *  already gone. */
      readWindowFrameState(): Promise<WindowFrameState | null>;
      startCaptureDrag(payload: { captureId: string; preset: RenderPreset }): void;
      /** Permission guide only: drag the running app bundle. */
      startPermissionGuideDrag(): void;
      startVideoDrag(payload: {
        captureId: string;
        format: "gif" | "mp4";
        preset: VideoPreset;
        range?: { start: number; end: number };
        segments?: Array<{ start: number; end: number }>;
        audio?: { includeSystemAudio: boolean; includeMicrophone: boolean };
        cacheOnly?: boolean;
        expectedCacheKey?: string;
      }): void;
      startCartZipDrag(payload: CartDragPayload): void;
      startBurstDrag(payload: BurstDragPayload): void;
      reportSelectorDiagnostics(payload: {
        innerWidth: number;
        innerHeight: number;
        outerWidth: number;
        outerHeight: number;
        devicePixelRatio: number;
        screenWidth: number;
        screenHeight: number;
      }): void;
      perfMark(payload: PerfMarkPayload): void;
    };
    /** Synchronous pre-React appearance bridge. Populated by the
     *  preload from `--pwrsnap-appearance=` argv (see
     *  `apps/desktop/src/preload/index.ts`). Consumed by the inline
     *  bootstrap script in `apps/desktop/src/renderer/index.html`
     *  before main.tsx loads. Undefined when the bridge isn't set
     *  (e.g. an old window opened before the additionalArguments
     *  pipeline existed) — the bootstrap falls back to localStorage. */
    __pwrsnapAppearance?: { theme: "system" | "dark" | "light" };
    /** Durable log path injected when the Logs BrowserWindow is created. */
    __pwrsnapLogFilePath?: string;
  }
}

export {};
