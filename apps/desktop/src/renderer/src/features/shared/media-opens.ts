// Device opens (`getUserMedia`) still in flight in this renderer.
//
// A component that is told to let its microphone or camera go stops the
// tracks it HAS, but an open it already asked for keeps going: the OS opens
// the device, the promise resolves, and only then does the component see it
// was disposed and stop it. In a multi-display capture selector that window
// is a second microphone: the display giving up the chooser says "released"
// and the next one opens its own while the first is still opening. So a
// release waits for `mediaOpensSettled()` before it answers.

let inFlight = 0;
let waiters: Array<() => void> = [];

function settleOne(): void {
  inFlight -= 1;
  if (inFlight > 0) return;
  // A macrotask, not now: the opener's own continuation — the one that sees
  // it was disposed and stops the stream — runs in this same microtask
  // drain, and must run before anyone is told the device is let go. It may
  // also start another open (a missing saved device retries the default),
  // which the count then holds.
  setTimeout(() => {
    if (inFlight > 0) return;
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  }, 0);
}

/** Count `open` as in flight until it settles; returns it unchanged. */
export function trackMediaOpen<T>(open: Promise<T>): Promise<T> {
  inFlight += 1;
  open.then(settleOne, settleOne);
  return open;
}

/**
 * Resolves once no device open is in flight in this renderer, or after
 * `boundMs` regardless: an open parked on a permission prompt nobody answers
 * must not hold a hand-off forever (and a second open would wait on the same
 * prompt, not open a second device).
 */
export function mediaOpensSettled(boundMs: number): Promise<void> {
  if (inFlight === 0) return Promise.resolve();
  return new Promise((resolve) => {
    const waiter = (): void => {
      clearTimeout(timer);
      resolve();
    };
    // Timed out: leave the list, so an open that never settles cannot
    // collect one waiter per hand-off.
    const timer = setTimeout(() => {
      waiters = waiters.filter((w) => w !== waiter);
      resolve();
    }, boundMs);
    waiters.push(waiter);
  });
}

/** Tests only: forget opens a previous test left unsettled on purpose (a
 *  prompt that never answers), which would otherwise hold every later
 *  release to the bound. */
export function __resetMediaOpensForTests(): void {
  inFlight = 0;
  waiters = [];
}
