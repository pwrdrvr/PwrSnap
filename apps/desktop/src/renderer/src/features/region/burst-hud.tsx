// The selector HUD's burst-aware pieces that need no selector state of their
// own: the words under the Shutter's rocker, and Burst's part of the key
// legend. They live outside RegionSelector because that one function sits at
// the renderer's bytecode budget (scripts/check-renderer-bytecode.mjs).

import type { ReactElement } from "react";
import type { BurstOptions, SelectorTerminalAction } from "@pwrsnap/shared";
import { burstPlanSummary, burstPlanTag, rateLabel } from "../burst/burst-options";

/**
 * The Shutter names its glyphs underneath (design: "PwrSnap Burst Rate
 * Limit.html", L2). aria-hidden: the buttons carry their names. The Burst
 * slot shows the plan instead of the word when it is not the default, so a
 * remembered 1/s is visible before ↵.
 */
export function ModeCaption({
  primary,
  burstShown,
  options
}: {
  readonly primary: SelectorTerminalAction;
  readonly burstShown: boolean;
  readonly options: BurstOptions;
}): ReactElement {
  const plan = burstPlanTag(options.fps, options.limitSeconds);
  return (
    <div
      className="region-hud__modecap"
      aria-hidden="true"
      data-burst={burstShown}
      data-testid="region-hud-mode-caption"
    >
      <span data-on={primary === "snap"}>Snap</span>
      {burstShown && (
        <span data-on={primary === "burst"} data-plan={plan !== null} data-testid="region-hud-burst-plan">
          {plan ?? "Burst"}
        </span>
      )}
      <span data-on={primary === "record"}>Rec</span>
    </div>
  );
}

/**
 * The Clapperboard commit button's word. All three are laid out in one
 * grid cell and only the live one is visible, so the button is always as
 * wide as its widest word: a word swap must not change the bar's width,
 * or the HUD around it moves (hud-pin.ts). The button's aria-label names
 * it; the words are decoration.
 */
export function CommitLabel({ action }: { readonly action: SelectorTerminalAction }): ReactElement {
  return (
    <span className="region-hud__go-label" aria-hidden="true">
      <span data-on={action === "snap"}>Capture</span>
      <span data-on={action === "burst"}>Burst</span>
      <span data-on={action === "record"}>Record</span>
    </span>
  );
}

/** Burst mode's keys in the legend: cursor, rate, limit, and the plan. */
export function BurstHint({
  captureCursor,
  options
}: {
  readonly captureCursor: boolean;
  readonly options: BurstOptions;
}): ReactElement {
  return (
    <>
      <span className="region-hint-sep">·</span>
      <span>
        <kbd>C</kbd>cursor: {captureCursor ? "on" : "off"}
      </span>
      <span className="region-hint-sep">·</span>
      <span>
        <kbd>F</kbd>rate: {rateLabel(options.fps)}
      </span>
      <span className="region-hint-sep">·</span>
      <span>
        <kbd>L</kbd>limit: {options.limitSeconds > 0 ? `${options.limitSeconds} s` : "none"}
      </span>
      <span className="region-hint-sep">·</span>
      <span data-testid="region-hint-burst-plan">{burstPlanSummary(options.fps, options.limitSeconds)}</span>
    </>
  );
}
