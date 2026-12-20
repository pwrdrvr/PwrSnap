// Keeps the selector HUD's core still while the HUD changes width.
//
// The HUD is centred on the screen. Choosing Burst or Record brings out the
// sources (the Shutter's wing; in the Clapperboard, a slate wider than the
// bar), picks add chips, and a centred box that changes width moves
// everything in it: Snap → Burst carried the rocker 38px left, so the
// pointer that had just clicked Burst sat on Rec, and Snap → Record carried
// it 161px (design: "PwrSnap HUD No Shift.html", option A).
//
// So the CORE — the span from the mode rocker's left edge to the commit
// button's right edge — is what sits on the screen's centre line, and the
// pill grows away from it: chips to the left, the wing and "?" to the right.
// The HUD is laid out centred as before and then offset by `left` (it is
// `position: relative`), which moves it without changing anyone's layout
// and, unlike a transform, does not make the HUD a containing block for
// fixed-position descendants. The offset is clamped so the HUD never
// leaves the screen's 24px margin; past that, centring wins.
//
// Everything is read from LAYOUT measures (offsetLeft / offsetWidth), never
// getBoundingClientRect, which would include the offset this writes (see
// docs/agents/renderer-ui.md, "Never mix a post-transform rect with a layout
// measure"). It writes the DOM directly — no React state, so no re-render.
// It pins inside every commit of the selector (a layout effect), so the
// HUD's new layout and its pin land together: a ResizeObserver alone waits
// for the next frame, and an input event that arrives first (the second
// click of a quick double-click) hit-tests the unpinned HUD. The observer
// stays for what React does not commit: fonts loading, the window resizing.
// The selector's children with state of their own (BurstModeButton's card,
// the microphone and camera popovers) only open absolutely positioned
// boxes, so none of them resizes the HUD; a child that ever does would be
// pinned a frame late, by the observer alone.

import { useLayoutEffect, type RefObject } from "react";

/** The screen margin the HUD keeps (`.region-controls`' max-width). */
const SCREEN_MARGIN_PX = 24;

/** The mode rocker, and the commit button: the HUD's core. */
const CORE_START = ".region-hud__mode";
const CORE_END = '[data-testid="region-hud-capture"]';

/**
 * `el`'s left edge from `ancestor`'s left border edge, in layout pixels:
 * each `offsetLeft` is from its offset parent's padding edge, so add that
 * parent's left border on the way up. Null if `ancestor` is not in `el`'s
 * offset-parent chain.
 */
function layoutLeft(el: HTMLElement, ancestor: HTMLElement): number | null {
  let x = 0;
  let node: HTMLElement = el;
  while (node !== ancestor) {
    const parent = node.offsetParent;
    if (!(parent instanceof HTMLElement)) return null;
    x += node.offsetLeft + parent.clientLeft;
    node = parent;
  }
  return x;
}

/**
 * The `left` offset that puts the core's centre on the HUD's centre line
 * (which layout already puts on the screen's), clamped to keep the HUD on
 * screen. 0 when there is no rocker (the pre-chooser bar).
 */
export function hudPinOffset(hud: HTMLElement, viewportWidth: number): number {
  const start = hud.querySelector<HTMLElement>(CORE_START);
  const end = hud.querySelector<HTMLElement>(CORE_END);
  if (start === null || end === null) return 0;
  const startLeft = layoutLeft(start, hud);
  const endLeft = layoutLeft(end, hud);
  if (startLeft === null || endLeft === null) return 0;
  const coreCentre = (startLeft + endLeft + end.offsetWidth) / 2;
  const offset = hud.offsetWidth / 2 - coreCentre;
  const room = Math.max(0, (viewportWidth - 2 * SCREEN_MARGIN_PX - hud.offsetWidth) / 2);
  return Math.round(Math.max(-room, Math.min(room, offset)));
}

function pinHud(hud: HTMLElement): void {
  const next = `${hudPinOffset(hud, window.innerWidth)}px`;
  if (hud.style.left !== next) hud.style.left = next;
}

/**
 * Pin the HUD's core to the screen's centre line, on every commit of the
 * component that calls this (whatever it changed may have resized the HUD)
 * and on every resize the commit did not cause. `key` names what can
 * replace the HUD element (it unmounts with `showHud`, and its style
 * changes with `hudStyle`).
 */
export function useHudPin(hudRef: RefObject<HTMLElement | null>, key: string): void {
  useLayoutEffect(() => {
    const hud = hudRef.current;
    if (hud !== null) pinHud(hud);
  });
  useLayoutEffect(() => {
    const hud = hudRef.current;
    if (hud === null) return undefined;
    const pin = (): void => pinHud(hud);
    // The HUD's own box changes with every chip, wing and slate; the bar's
    // with the rocker and the commit button.
    // (jsdom has no ResizeObserver; Chromium always does.)
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(pin) : null;
    observer?.observe(hud);
    const bar = hud.querySelector(".region-hud__bar");
    if (bar !== null) observer?.observe(bar);
    window.addEventListener("resize", pin);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", pin);
      hud.style.left = "";
    };
  }, [hudRef, key]);
}
