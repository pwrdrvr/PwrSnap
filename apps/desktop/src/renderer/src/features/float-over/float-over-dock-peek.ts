// The peek that flies out of the float-over's edge tabs: a bigger look at
// one snap, with copy S / M / L, Open full size and Trash. Two pure parts
// live here so they can be tested without a window: the hover-intent
// state machine (when the card opens, swaps and closes) and the geometry
// (where the card sits beside the stack, and how far the window has to
// grow above the stack to hold it). Design: the "Snap Actions" page of
// the PwrSnap design canvas.

/** Rest on one tab this long before its card opens. Sweeping across the
 *  tabs on the way somewhere else opens nothing. */
export const PEEK_INTENT_MS = 350;
/** Outside both the card and the tabs this long before the card closes.
 *  Covers the trip across the gap between a tab and its card. */
export const PEEK_CLOSE_MS = 250;

/** Card geometry, CSS px. The card has a fixed size so the dock's window
 *  can be laid out before the card has painted. */
export const PEEK_CARD_WIDTH = 300;
export const PEEK_CARD_HEIGHT = 262;
/** Between the card and the pulled-out tabs. */
export const PEEK_GAP = 10;
/** Room left for the card's shadow inside the window, on every side but
 *  the stack's. */
export const PEEK_SHADOW = 14;

export type PeekState =
  | { readonly kind: "idle" }
  /** The intent timer is running for this tab. */
  | { readonly kind: "pending"; readonly id: string }
  /** The card shows `id`. `inside` is where the pointer is; "none" runs
   *  the close timer. */
  | { readonly kind: "open"; readonly id: string; readonly inside: "tab" | "card" | "none" };

export type PeekEvent =
  /** The pointer came onto a tab. */
  | { readonly type: "tab-enter"; readonly id: string }
  /** The pointer came onto the card. */
  | { readonly type: "card-enter" }
  /** The pointer left a tab or the card, onto nothing drawn. */
  | { readonly type: "leave" }
  /** The intent timer for `id` ran out. */
  | { readonly type: "intent-elapsed"; readonly id: string }
  /** The close timer ran out. */
  | { readonly type: "close-elapsed" }
  /** A press on a tab: it may become a drag of the stack, or a click
   *  that opens the toast. Either way the card goes. */
  | { readonly type: "press" }
  /** The card did its job (Open full size, Trash), or the window stopped
   *  being the dock. */
  | { readonly type: "dismiss" }
  /** The dock's snaps changed: a card for a snap no longer there goes. */
  | { readonly type: "items"; readonly ids: readonly string[] };

export const PEEK_IDLE: PeekState = { kind: "idle" };

export function peekReducer(state: PeekState, event: PeekEvent): PeekState {
  switch (event.type) {
    case "tab-enter":
      // Once a card is open, another tab swaps it at once, as an open
      // menu bar does. Otherwise the pointer has to rest first.
      if (state.kind === "open") return { kind: "open", id: event.id, inside: "tab" };
      return { kind: "pending", id: event.id };
    case "card-enter":
      return state.kind === "open" ? { ...state, inside: "card" } : state;
    case "leave":
      if (state.kind === "pending") return PEEK_IDLE;
      if (state.kind === "open") return { ...state, inside: "none" };
      return state;
    case "intent-elapsed":
      return state.kind === "pending" && state.id === event.id
        ? { kind: "open", id: event.id, inside: "tab" }
        : state;
    case "close-elapsed":
      return state.kind === "open" && state.inside === "none" ? PEEK_IDLE : state;
    case "press":
    case "dismiss":
      return PEEK_IDLE;
    case "items":
      return state.kind !== "idle" && !event.ids.includes(state.id) ? PEEK_IDLE : state;
  }
}

/** The timer a state asks for, if any. A new state replaces the old
 *  timer, which is how moving to another tab restarts the intent wait. */
export function peekTimer(
  state: PeekState
): { readonly event: PeekEvent; readonly ms: number } | null {
  if (state.kind === "pending") {
    return { event: { type: "intent-elapsed", id: state.id }, ms: PEEK_INTENT_MS };
  }
  if (state.kind === "open" && state.inside === "none") {
    return { event: { type: "close-elapsed" }, ms: PEEK_CLOSE_MS };
  }
  return null;
}

export type PeekLayout = {
  /** The whole window's content, CSS px. */
  readonly width: number;
  readonly height: number;
  /** How far below the top of the window the stack sits. Main places the
   *  window this far above the stack's own spot, so the tabs do not move. */
  readonly stackTop: number;
  /** The card's top edge, from the top of the window. */
  readonly cardTop: number;
  /** The card's nub, from the card's top edge, centred on the tab. */
  readonly nubTop: number;
};

/**
 * Where the card goes for the tab whose box is `tabTop`..`tabTop +
 * tabHeight` inside a stack `stackHeight` tall. The card centres on the
 * tab, then slides to stay inside the room the work area leaves above
 * (`roomAbove`) and below (`roomBelow`) the stack. The window grows to
 * hold the stack and the card, plus room for the card's shadow where the
 * screen allows it.
 */
export function peekLayout(options: {
  readonly stackWidth: number;
  readonly stackHeight: number;
  readonly tabTop: number;
  readonly tabHeight: number;
  readonly roomAbove: number;
  readonly roomBelow: number;
}): PeekLayout {
  const { stackWidth, stackHeight, tabTop, tabHeight } = options;
  const roomAbove = Math.max(0, finiteOr(options.roomAbove, 0));
  const roomBelow = Math.max(0, finiteOr(options.roomBelow, 0));
  const tabCentre = tabTop + tabHeight / 2;
  // Relative to the stack's top. The space the card may use runs from
  // `roomAbove` above the stack to `roomBelow` below it.
  const minTop = -roomAbove;
  const maxTop = stackHeight + roomBelow - PEEK_CARD_HEIGHT;
  let cardTopInStack = tabCentre - PEEK_CARD_HEIGHT / 2;
  // Too little room for the card at all: pin it to the top of the room,
  // and the window backstop in main clips the rest.
  cardTopInStack = maxTop < minTop ? minTop : clamp(cardTopInStack, minTop, maxTop);
  // Shadow room where the screen has it, never past the work area.
  const shadowAbove = Math.min(PEEK_SHADOW, cardTopInStack - minTop);
  const shadowBelow = Math.min(PEEK_SHADOW, stackHeight + roomBelow - (cardTopInStack + PEEK_CARD_HEIGHT));
  const windowTopInStack = Math.min(0, cardTopInStack - Math.max(0, shadowAbove));
  const windowBottomInStack = Math.max(
    stackHeight,
    cardTopInStack + PEEK_CARD_HEIGHT + Math.max(0, shadowBelow)
  );
  const stackTop = Math.round(-windowTopInStack);
  const cardTop = Math.round(cardTopInStack + stackTop);
  const nubTop = clamp(Math.round(tabCentre + stackTop - cardTop), 14, PEEK_CARD_HEIGHT - 14);
  return {
    width: stackWidth + PEEK_GAP + PEEK_CARD_WIDTH + PEEK_SHADOW,
    height: Math.round(windowBottomInStack - windowTopInStack),
    stackTop,
    cardTop,
    nubTop
  };
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max);
}

function finiteOr(value: number, fallback: number): number {
  return Number.isFinite(value) ? value : fallback;
}
