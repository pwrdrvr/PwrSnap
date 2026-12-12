// The words for a burst's rate and limit, shared by the selector that sets
// them and the recording HUD that runs them, so the two never describe the
// same take differently.

import {
  BURST_FPS_CHOICES,
  BURST_LIMIT_CHOICES,
  BURST_OPTIONS_DEFAULT,
  burstRingSeconds,
  stepChoice,
  type BurstOptions,
  type SettingsPatch
} from "@pwrsnap/shared";

/** One step of the rate or the limit (`1` forward, `-1` back), wrapping. */
export function stepBurstOptions(
  current: BurstOptions,
  field: "fps" | "limitSeconds",
  direction: 1 | -1
): BurstOptions {
  return field === "fps"
    ? { ...current, fps: stepChoice(BURST_FPS_CHOICES, current.fps, direction) }
    : { ...current, limitSeconds: stepChoice(BURST_LIMIT_CHOICES, current.limitSeconds, direction) };
}

/** The settings write for a change of plan: only the fields that changed,
 *  or null when nothing did. */
export function burstSettingsPatch(
  current: BurstOptions,
  next: BurstOptions
): NonNullable<SettingsPatch["recording"]> | null {
  const recording = {
    ...(next.fps !== current.fps ? { burstFps: next.fps } : {}),
    ...(next.limitSeconds !== current.limitSeconds ? { burstLimitSeconds: next.limitSeconds } : {})
  };
  return Object.keys(recording).length > 0 ? recording : null;
}

/** "45 s", "5 min", "2 min 30 s". */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest === 0 ? `${m} min` : `${m} min ${rest} s`;
}

/** A rate button's face: "3/s". */
export function rateLabel(fps: number): string {
  return `${fps}/s`;
}

/** A limit button's face: "5 s", or "∞" for until Stop. */
export function limitLabel(limitSeconds: number): string {
  return limitSeconds > 0 ? `${limitSeconds} s` : "∞";
}

/** One line saying what a burst at this rate and limit will do. */
export function burstPlanSummary(fps: number, limitSeconds: number): string {
  return limitSeconds > 0
    ? `${rateLabel(fps)} · stops after ${limitSeconds} s`
    : `${rateLabel(fps)} · keeps the last ${formatSpan(burstRingSeconds(fps))}`;
}

/** The Burst card's last line: what pressing ↵ will do with this plan. */
export function burstOutcome(fps: number, limitSeconds: number): string {
  return limitSeconds > 0
    ? `Stops by itself after ${limitSeconds} s and opens the review.`
    : `Runs until Stop; keeps the last ${formatSpan(burstRingSeconds(fps))}.`;
}

/**
 * The plan, short enough for the caption under the Burst glyph: "1/s·5s",
 * "3/s", "30s". Null at the defaults, where the caption just says Burst —
 * the tag is there so a remembered non-default is visible before ↵.
 */
export function burstPlanTag(fps: number, limitSeconds: number): string | null {
  const parts: string[] = [];
  if (fps !== BURST_OPTIONS_DEFAULT.fps) parts.push(rateLabel(fps));
  if (limitSeconds !== BURST_OPTIONS_DEFAULT.limitSeconds) parts.push(`${limitSeconds}s`);
  return parts.length > 0 ? parts.join("·") : null;
}

/** The recording HUD's caption while a burst runs. A limited take carries
 *  its countdown on the timer, so the caption only says it will stop. */
export function burstCaption(fps: number, limitSeconds: number): string {
  const rate = fps === 1 ? "1 still a second" : `${fps} stills a second`;
  return limitSeconds > 0
    ? `${rate} while the screen changes · stops by itself`
    : `${rate} while the screen changes · keeps the last ${formatSpan(burstRingSeconds(fps))}`;
}
