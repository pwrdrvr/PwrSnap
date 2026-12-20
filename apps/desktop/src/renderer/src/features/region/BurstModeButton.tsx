// The chooser's Burst button and the card that opens when the pointer rests
// on it (design: "PwrSnap Burst Rate Limit.html", option D).
//
// The card IS Burst's tooltip, grown controls: what a burst is, then the
// rate and the limit as two rows of buttons. It replaces the fast tooltip
// rather than joining it — the button carries no `data-tip` while the card
// is on offer — so the two never show together.
//
// Hover, not click, because a click on Burst already means "choose Burst"
// and must keep meaning it. The card opens after the tooltip's delay and
// stays while the pointer is on the button, the card, or the gap between
// (the wrapper's ::before bridges it while the card is open, and both sit
// inside one wrapper, so `pointerleave` fires only on leaving all three).
// The bridge must never reach over a control: see region.css. Escape
// closes it through the focus hooks — in the selector Escape is forwarded
// from main, and `dismissForwardedEscape` gives it to this card before the
// selection.
//
// Keyboard: `B` chooses Burst and `F` / `L` step the rate and limit; the
// card never needs focus. Tab in the selector walks windows, not the HUD.

import { useEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import {
  BURST_FPS_CHOICES,
  BURST_LIMIT_CHOICES,
  type BurstFps,
  type BurstLimitSeconds,
  type BurstOptions
} from "@pwrsnap/shared";
import { useDismissable } from "../../lib/useDismissable";
import { burstOutcome, limitLabel, rateLabel } from "../burst/burst-options";

/** The fast tooltip's own delay, so hovering Burst feels like hovering anything else. */
export const BURST_CARD_OPEN_MS = 350;
/** Long enough to cross from the button into the card on a diagonal. */
export const BURST_CARD_CLOSE_MS = 300;

export function BurstModeButton({
  pressed,
  usable,
  options,
  onChoose,
  onSet,
  children
}: {
  readonly pressed: boolean;
  /** False at two or more picks: Burst is refused and explains why in a tooltip. */
  readonly usable: boolean;
  readonly options: BurstOptions;
  readonly onChoose: () => void;
  /** A rate or limit picked in the card. Picking one also chooses Burst. */
  readonly onSet: (next: BurstOptions) => void;
  /** The button's face (the glyph, or "BURST"). */
  readonly children: ReactNode;
}): ReactElement {
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  const clearTimer = (): void => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };
  const schedule = (next: boolean, ms: number): void => {
    clearTimer();
    timer.current = setTimeout(() => {
      timer.current = null;
      setOpen(next);
    }, ms);
  };

  useEffect(() => clearTimer, []);
  // Refused Burst has nothing to set; a hidden (pre-warmed) selector takes
  // the card down with it, since no pointerleave will ever come.
  useEffect(() => {
    if (!usable) {
      clearTimer();
      setOpen(false);
    }
  }, [usable]);
  useEffect(() => {
    const hidden = (): void => {
      if (document.hidden) {
        clearTimer();
        setOpen(false);
      }
    };
    document.addEventListener("visibilitychange", hidden);
    return () => document.removeEventListener("visibilitychange", hidden);
  }, []);

  useDismissable({ open, onDismiss: () => setOpen(false), surfaceRef: cardRef, triggerRef: buttonRef });

  const set = (patch: Partial<BurstOptions>): void => onSet({ ...options, ...patch });

  return (
    <span
      className="region-hud__burst"
      data-card-open={open}
      onPointerEnter={() => {
        if (usable) schedule(true, open ? 0 : BURST_CARD_OPEN_MS);
      }}
      onPointerLeave={() => schedule(false, BURST_CARD_CLOSE_MS)}
    >
      <button
        ref={buttonRef}
        type="button"
        className="region-hud__mode-btn region-hud__mode-btn--burst"
        data-testid="region-hud-mode-burst"
        aria-pressed={pressed}
        aria-disabled={!usable}
        aria-label={usable ? "Burst" : "Burst unavailable"}
        aria-keyshortcuts={usable ? "B" : undefined}
        aria-expanded={usable ? open : undefined}
        {...(usable
          ? {}
          : {
              "data-tip": "Burst unavailable",
              "data-tip-detail": "A burst is one rectangle. Remove picks or drag a region."
            })}
        onClick={onChoose}
      >
        {children}
      </button>
      {open && (
        <div
          ref={cardRef}
          className="burst-card"
          role="dialog"
          aria-label="Burst"
          data-testid="region-hud-burst-card"
        >
          <div className="burst-card__title">
            Burst<kbd>B</kbd>
          </div>
          <div className="burst-card__line">
            A run of stills of the selection. Pick the ones to keep, or make a timed contact sheet.
          </div>
          <div className="burst-card__head" id="burst-card-rate">
            Rate · at most, when the screen changes
          </div>
          <div className="burst-card__seg" role="group" aria-labelledby="burst-card-rate">
            {BURST_FPS_CHOICES.map((fps: BurstFps) => (
              <button
                key={fps}
                type="button"
                aria-pressed={options.fps === fps}
                aria-label={fps === 1 ? "1 still a second" : `${fps} stills a second`}
                data-testid={`region-hud-burst-rate-${fps}`}
                onClick={() => set({ fps })}
              >
                {rateLabel(fps)}
              </button>
            ))}
          </div>
          <div className="burst-card__head" id="burst-card-limit">
            Stop after
          </div>
          <div className="burst-card__seg" role="group" aria-labelledby="burst-card-limit">
            {BURST_LIMIT_CHOICES.map((limitSeconds: BurstLimitSeconds) => (
              <button
                key={limitSeconds}
                type="button"
                aria-pressed={options.limitSeconds === limitSeconds}
                aria-label={limitSeconds > 0 ? `Stop after ${limitSeconds} seconds` : "No limit"}
                data-testid={`region-hud-burst-limit-${limitSeconds}`}
                onClick={() => set({ limitSeconds })}
              >
                {limitLabel(limitSeconds)}
              </button>
            ))}
          </div>
          <div className="burst-card__foot" data-testid="region-hud-burst-outcome">
            {burstOutcome(options.fps, options.limitSeconds)}
            {!pressed && " Picking one switches to Burst."}
          </div>
          <div className="burst-card__keys">
            <kbd>F</kbd> rate · <kbd>L</kbd> limit · <kbd>esc</kbd> close
          </div>
        </div>
      )}
    </span>
  );
}
