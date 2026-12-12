import {
  isBurstFps,
  isBurstLimitSeconds,
  isSelectorTerminalAction,
  RecordingCameraSchema,
  RecordingDevicePreferenceSchema,
  RecordingMicrophoneSchema,
  type SelectorChooserState
} from "@pwrsnap/shared";

// Which display's selector holds the Snap / Burst / Record chooser in a
// multi-display session.
//
// One renderer holds it at a time: the chooser carries the microphone
// meter and the camera preview, and N of them would open N microphone
// streams. It is the display the user is acting on, so it follows the
// keyboard, which already follows the pointer (`region-selector:focus`).
//
// A hand-off is two-phase because the renderers are separate processes and
// IPC to two of them is not ordered: main revokes the holder, waits for it
// to say it has let its microphone and camera go (carrying what the user
// had chosen), and only then grants the next display. While a release is
// in flight nobody holds the chooser, and a further claim only re-aims it.

export type ChooserHandoff = {
  /** The display whose selector holds the chooser; null while a release
   *  is in flight. */
  holder: number | null;
  /** The display asked to release, whose answer is awaited. */
  releasing: number | null;
  /** The display that gets the chooser once the release lands. */
  target: number | null;
  /** What the user had chosen, as the last holder released it. Null
   *  until a first release: every renderer was seeded with the same
   *  choices, so the seed is the answer until the user changes one. */
  state: SelectorChooserState | null;
};

export type ChooserMessage =
  | { displayId: number; held: false }
  | { displayId: number; held: true; state: SelectorChooserState | null };

export function newChooserHandoff(holder: number): ChooserHandoff {
  return { holder, releasing: null, target: null, state: null };
}

/**
 * The user is acting on `displayId`. Returns what to send. `alive` says
 * whether a display's selector can still answer; one that cannot (its
 * window is gone) is treated as released, holding nothing.
 */
export function claimChooser(
  handoff: ChooserHandoff,
  displayId: number,
  alive: (displayId: number) => boolean
): ChooserMessage[] {
  if (handoff.holder === displayId) return [];
  if (handoff.holder !== null) {
    const from = handoff.holder;
    handoff.holder = null;
    handoff.target = displayId;
    if (!alive(from)) return grant(handoff);
    handoff.releasing = from;
    return [{ displayId: from, held: false }];
  }
  // A release is in flight: re-aim it. Its answer still has to land first,
  // even when the claim is the releasing display's own.
  handoff.target = displayId;
  if (handoff.releasing === null || !alive(handoff.releasing)) {
    handoff.releasing = null;
    return grant(handoff);
  }
  return [];
}

/** `displayId`'s selector has let its media go and reports the choices,
 *  or null when its report was unreadable: it is released all the same,
 *  and the last good choices are handed on. */
export function chooserReleased(
  handoff: ChooserHandoff,
  displayId: number,
  state: SelectorChooserState | null
): ChooserMessage[] {
  if (handoff.releasing !== displayId) return [];
  handoff.releasing = null;
  if (state !== null) handoff.state = state;
  return grant(handoff);
}

function grant(handoff: ChooserHandoff): ChooserMessage[] {
  const to = handoff.target;
  handoff.target = null;
  if (to === null) return [];
  handoff.holder = to;
  return [{ displayId: to, held: true, state: handoff.state }];
}

function isDevice(value: unknown): boolean {
  return value === null || RecordingDevicePreferenceSchema.safeParse(value).success;
}

/** A renderer's release report, checked before it is relayed to another
 *  renderer. Anything malformed is refused whole. */
export function parseChooserState(value: unknown): SelectorChooserState | null {
  if (value === null || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if (!isSelectorTerminalAction(v.terminal)) return null;
  if (typeof v.captureCursor !== "boolean" || typeof v.cameraOn !== "boolean") return null;
  if (!isDevice(v.microphoneDevice) || !isDevice(v.cameraDevice)) return null;
  const burst = v.burst as Record<string, unknown> | null | undefined;
  if (burst === null || typeof burst !== "object") return null;
  if (!isBurstFps(burst.fps) || !isBurstLimitSeconds(burst.limitSeconds)) return null;
  const sources = parseSources(v.sources);
  if (sources === undefined) return null;
  return {
    terminal: v.terminal,
    captureCursor: v.captureCursor,
    cameraOn: v.cameraOn,
    microphoneDevice: v.microphoneDevice as SelectorChooserState["microphoneDevice"],
    cameraDevice: v.cameraDevice as SelectorChooserState["cameraDevice"],
    burst: { fps: burst.fps, limitSeconds: burst.limitSeconds },
    sources
  };
}

/** The source chips, or `undefined` when malformed. */
function parseSources(value: unknown): SelectorChooserState["sources"] | undefined {
  if (value === null) return null;
  if (typeof value !== "object") return undefined;
  const v = value as Record<string, unknown>;
  if (typeof v.microphone !== "boolean" || typeof v.systemAudio !== "boolean") return undefined;
  const sources: NonNullable<SelectorChooserState["sources"]> = {
    microphone: v.microphone,
    systemAudio: v.systemAudio
  };
  if (v.camera !== undefined) {
    const camera = RecordingCameraSchema.safeParse(v.camera);
    if (!camera.success) return undefined;
    sources.camera = camera.data;
  }
  if (v.microphoneDevice !== undefined) {
    const device = RecordingMicrophoneSchema.safeParse(v.microphoneDevice);
    if (!device.success) return undefined;
    sources.microphoneDevice = device.data;
  }
  return sources;
}
