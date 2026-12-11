import { performance } from "node:perf_hooks";

/** Long enough to absorb Windows' duplicate callback burst after one chord. */
export const INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS = 750;

export type InteractiveCaptureHotkeyDecision =
  | Readonly<{
      status: "accepted";
      reason: "leading_edge";
      ageMs: number | null;
      completion: Promise<void>;
    }>
  | Readonly<{
      /** A new chord while a capture is active: the user is pressing the
       *  hotkey again to get out. The caller cancels the active selector
       *  rather than ignoring the press (a selector whose renderer has
       *  stopped responding otherwise has no way out). No task starts. */
      status: "repressed";
      reason: "active";
      ageMs: number;
    }>
  | Readonly<{
      status: "suppressed";
      reason: "active" | "debounce";
      ageMs: number;
    }>;

type InteractiveCaptureHotkeyGateOptions = Readonly<{
  now?: () => number;
  debounceMs?: number;
}>;

/**
 * Leading-edge gate for selector-based global shortcuts.
 *
 * `tryStart()` claims the shared slot synchronously, then invokes `task` in the
 * same native shortcut callback so capture timing keeps its callback boundary.
 * The active slot covers the full picker lifecycle, so a second chord never
 * starts a second capture. Within `debounceMs` of the last chord the gate acted
 * on, a press is the same chord's duplicate native callback (Windows delivers a
 * burst) and is suppressed. After that, a press while a capture is active is a
 * deliberate re-press and is reported as `repressed` so the caller can cancel
 * the picker; the debounce then restarts from the re-press, so the re-press's
 * own duplicates cannot start a fresh capture once the cancel has completed.
 */
export function createInteractiveCaptureHotkeyGate(
  options: InteractiveCaptureHotkeyGateOptions = {}
): Readonly<{
  tryStart(task: () => Promise<void>): InteractiveCaptureHotkeyDecision;
}> {
  const now = options.now ?? (() => performance.now());
  const debounceMs =
    options.debounceMs ?? INTERACTIVE_CAPTURE_HOTKEY_DEBOUNCE_MS;
  if (!Number.isFinite(debounceMs) || debounceMs < 0) {
    throw new RangeError(
      "interactive capture hotkey debounce must be a finite non-negative number"
    );
  }

  let sequence = 0;
  let activeSequence: number | null = null;
  let activeStartedAtMs = 0;
  /** The last chord the gate acted on: an accepted start or a re-press. */
  let lastChordAtMs: number | null = null;

  const elapsedSince = (observedAtMs: number, startedAtMs: number): number =>
    Math.max(0, observedAtMs - startedAtMs);

  return {
    tryStart(task): InteractiveCaptureHotkeyDecision {
      const observedAtMs = now();
      const sinceChordMs =
        lastChordAtMs === null
          ? null
          : elapsedSince(observedAtMs, lastChordAtMs);
      const sameChord = sinceChordMs !== null && sinceChordMs < debounceMs;
      if (activeSequence !== null) {
        const ageMs = elapsedSince(observedAtMs, activeStartedAtMs);
        if (sameChord) return { status: "suppressed", reason: "active", ageMs };
        lastChordAtMs = observedAtMs;
        return { status: "repressed", reason: "active", ageMs };
      }

      if (sameChord) {
        return { status: "suppressed", reason: "debounce", ageMs: sinceChordMs };
      }

      const ownSequence = ++sequence;
      activeSequence = ownSequence;
      activeStartedAtMs = observedAtMs;
      lastChordAtMs = observedAtMs;
      let taskCompletion: Promise<void>;
      try {
        taskCompletion = task();
      } catch (cause) {
        taskCompletion = Promise.reject(cause);
      }
      const completion = taskCompletion.finally(() => {
        if (activeSequence === ownSequence) activeSequence = null;
      });
      return {
        status: "accepted",
        reason: "leading_edge",
        ageMs: sinceChordMs,
        completion
      };
    }
  };
}
