// Browser fixture for BurstModeButton.hit.test.ts: the selector HUD's
// chooser row (Snap · Burst · Rec rocker, the commit, the help button) in
// both HUD styles, styled by the app's real stylesheet, with the real
// BurstModeButton in the middle. Everything around Burst mirrors the class
// structure RegionSelector renders (see the HUD block there); it carries no
// selector state, only a log of which control each click reached.
//
// Built by Vite into an IIFE and loaded into headless Chromium, because the
// bug this guards is hit testing — what the pointer is actually over — and
// jsdom does no layout.

import { useState, type ReactElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { BURST_OPTIONS_DEFAULT, type BurstOptions, type SelectorTerminalAction } from "@pwrsnap/shared";
import "../../../styles/app.css";
import { BurstModeButton } from "../BurstModeButton";
import { ModeCaption } from "../burst-hud";

type HudStyle = "shutter" | "clapperboard";

declare global {
  interface Window {
    /** Every control a click reached, in order. */
    __burstHitLog: string[];
    /** Remounts the HUD in the given style with a clean state. */
    __burstHitMount: (style: HudStyle) => void;
  }
}

function Hud({ hudStyle }: { readonly hudStyle: HudStyle }): ReactElement {
  const [primary, setPrimary] = useState<SelectorTerminalAction>("snap");
  const [options, setOptions] = useState<BurstOptions>(BURST_OPTIONS_DEFAULT);
  const log = (what: string): void => {
    window.__burstHitLog.push(what);
  };
  const choose = (next: SelectorTerminalAction): void => {
    log(next);
    setPrimary(next);
  };
  return (
    <div className="region-controls">
      <div
        className={`region-hud region-hud--${hudStyle} region-hud--chooser-only`}
        data-hud-style={hudStyle}
        data-mode={primary}
        data-region-hud
        data-testid="region-hud"
      >
        {hudStyle === "clapperboard" && <div className="region-hud__clap" aria-hidden="true" />}
        <div className="region-hud__bar">
          <div className="region-hud__modecol">
            <div
              className="region-hud__mode"
              role="group"
              aria-label="Snap, burst or record"
              data-mode={primary}
              data-burst
            >
              <button
                type="button"
                className="region-hud__mode-btn"
                data-testid="region-hud-mode-snap"
                aria-pressed={primary === "snap"}
                aria-label="Snap"
                onClick={() => choose("snap")}
              >
                {hudStyle === "shutter" ? <i aria-hidden="true">◻</i> : "SNAP"}
              </button>
              <BurstModeButton
                pressed={primary === "burst"}
                usable
                options={options}
                onChoose={() => choose("burst")}
                onSet={(next) => {
                  log("burst-card-set");
                  setOptions(next);
                  setPrimary("burst");
                }}
              >
                {hudStyle === "shutter" ? <i aria-hidden="true">▣</i> : "BURST"}
              </BurstModeButton>
              <button
                type="button"
                className="region-hud__mode-btn region-hud__mode-btn--rec"
                data-testid="region-hud-mode-record"
                aria-pressed={primary === "record"}
                aria-label="Record"
                onClick={() => choose("record")}
              >
                {hudStyle === "shutter" ? <i aria-hidden="true">●</i> : "REC"}
              </button>
            </div>
            {hudStyle === "shutter" && <ModeCaption primary={primary} burstShown options={options} />}
          </div>
          {hudStyle === "clapperboard" && <span className="region-hud__fill" />}
          <button
            type="button"
            className={hudStyle === "shutter" ? "region-hud__shutter" : "region-hud__go"}
            data-testid="region-hud-capture"
            aria-label="Capture (Return)"
            onClick={() => log("capture")}
          >
            {hudStyle === "shutter" ? <i aria-hidden="true" /> : "Capture"}
          </button>
          <button
            type="button"
            className="region-hint-toggle region-hud__help"
            data-testid="region-hint-toggle"
            aria-label="Keyboard shortcuts"
            onClick={() => log("help")}
          >
            ?
          </button>
        </div>
      </div>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
let mounts = 0;
window.__burstHitLog = [];
window.__burstHitMount = (style) => {
  window.__burstHitLog = [];
  mounts++;
  // A new key per mount: a clean BurstModeButton (card closed, no timer),
  // committed before this returns so no run sees the last one's card.
  flushSync(() => root.render(<Hud key={mounts} hudStyle={style} />));
};
