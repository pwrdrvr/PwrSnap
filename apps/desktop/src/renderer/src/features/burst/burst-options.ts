// The words for a burst's rate and limit, shared by the selector that sets
// them and the recording HUD that runs them, so the two never describe the
// same take differently.

import { burstRingSeconds } from "@pwrsnap/shared";

/** "45 s", "5 min", "2 min 30 s". */
export function formatSpan(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  const rest = s % 60;
  return rest === 0 ? `${m} min` : `${m} min ${rest} s`;
}

/** The rate control's face: "3/s". */
export function rateLabel(fps: number): string {
  return `${fps}/s`;
}

/** The limit control's face: "5 s", or "∞" for until Stop. */
export function limitLabel(limitSeconds: number): string {
  return limitSeconds > 0 ? `${limitSeconds} s` : "∞";
}

/** The rate control's tooltip line. */
export function rateDetail(fps: number): string {
  return fps === 1
    ? "At most one still a second, and only when the screen changed"
    : `At most ${fps} stills a second, and only when the screen changed`;
}

/** The limit control's tooltip line. */
export function limitDetail(fps: number, limitSeconds: number): string {
  return limitSeconds > 0
    ? `Stops by itself after ${limitSeconds} s and opens the review`
    : `Runs until you stop it, keeping the last ${formatSpan(burstRingSeconds(fps))}`;
}

/** One line saying what a burst at this rate and limit will do. */
export function burstPlanSummary(fps: number, limitSeconds: number): string {
  return limitSeconds > 0
    ? `${rateLabel(fps)} · stops after ${limitSeconds} s`
    : `${rateLabel(fps)} · keeps the last ${formatSpan(burstRingSeconds(fps))}`;
}

/** The recording HUD's caption while a burst runs. With a limit it counts
 *  down on the same clock as the HUD's timer. */
export function burstCaption(fps: number, limitSeconds: number, elapsedSec: number): string {
  const rate = fps === 1 ? "1 still a second" : `${fps} stills a second`;
  return limitSeconds > 0
    ? `${rate} while the screen changes · stops in ${formatSpan(Math.max(0, limitSeconds - elapsedSec))}`
    : `${rate} while the screen changes · keeps the last ${formatSpan(burstRingSeconds(fps))}`;
}
