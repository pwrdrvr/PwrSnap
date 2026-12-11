// Liveness watchdog for visible region-selector surfaces.
//
// A selector window is a full-screen, always-on-top, transparent panel
// that takes every click on its display. Main cannot tell a working
// selector renderer from one whose React tree failed to mount, wedged, or
// lost its listeners: the window stays up either way, and a dead renderer
// never sends the result that would take it down. This monitor makes the
// renderer prove, on a heartbeat, that the selector it is drawing is the
// session main thinks is on screen. A surface that stops proving it is
// reported lost, and the region selector then cancels the session.
//
// Pure policy: the clock, timers and IPC are injected so the model test
// can drive it with fake time.

/** How often main pings every visible selector surface. */
export const SELECTOR_LIVENESS_PING_INTERVAL_MS = 1_000;
/** A surface with no accepted answer for this long is lost. Generous on
 *  purpose: a healthy renderer answers in a frame, and the cost of a false
 *  positive is a cancelled capture, not data loss. */
export const SELECTOR_LIVENESS_TIMEOUT_MS = 5_000;
/** After a forwarded Escape the user is asking to leave. A renderer that
 *  cannot answer a ping in this long cannot have handled the Escape. */
export const SELECTOR_ESCAPE_PROBE_TIMEOUT_MS = 1_000;
/** A check that runs this much later than it was scheduled means main's
 *  own event loop stalled, and the answers may be queued behind the check.
 *  Such a check re-arms instead of judging the renderer. */
export const SELECTOR_LIVENESS_STALL_TOLERANCE_MS = 250;

export type SelectorLivenessLoss = Readonly<{
  key: number;
  screenUrl: string;
  cause: "timeout" | "escape_probe";
  sinceLastAnswerMs: number;
  answered: boolean;
}>;

type Watched = {
  screenUrl: string;
  token: string;
  watchedAt: number;
  lastAnswerAt: number | null;
  deadlineAt: number;
  cause: SelectorLivenessLoss["cause"];
};

type TimerHandle = unknown;

export type SelectorLivenessMonitorOptions = Readonly<{
  now: () => number;
  setTimer: (callback: () => void, ms: number) => TimerHandle;
  clearTimer: (handle: TimerHandle) => void;
  sendPing: (key: number, payload: { token: string }) => void;
  onLost: (loss: SelectorLivenessLoss) => void;
}>;

export type SelectorLivenessMonitor = Readonly<{
  /** Start watching a surface that just became visible. `key` is its
   *  webContents id; `screenUrl` the snapshot it must be drawing.
   *  Idempotent for the same key and snapshot. */
  watch(key: number, screenUrl: string): void;
  /** An answer from the renderer. Accepted only when it echoes the token
   *  of this watch and names the same snapshot. */
  answer(key: number, payload: unknown): boolean;
  /** The user pressed Escape: every watched surface must answer soon. */
  probe(): void;
  isWatching(key: number): boolean;
  /** Stop watching everything (session ended). */
  clear(): void;
}>;

export function createSelectorLivenessMonitor(
  options: SelectorLivenessMonitorOptions
): SelectorLivenessMonitor {
  const watched = new Map<number, Watched>();
  let tokenCounter = 0;
  let tickTimer: TimerHandle | null = null;
  let probeTimer: TimerHandle | null = null;
  /** The last check was late and deferred judgment. The next one judges
   *  whatever its timing, so a main thread that is late on every tick
   *  cannot keep a dead renderer on screen forever. */
  let deferredLastCheck = false;

  const stopTimers = (): void => {
    if (tickTimer !== null) options.clearTimer(tickTimer);
    if (probeTimer !== null) options.clearTimer(probeTimer);
    tickTimer = null;
    probeTimer = null;
  };

  const pingAll = (): void => {
    for (const [key, entry] of watched) options.sendPing(key, { token: entry.token });
  };

  // Judge every deadline. A late check means main stalled: push the
  // deadlines out past this moment instead of blaming the renderer for
  // answers main has not read yet — once. Two late checks in a row judge.
  const check = (scheduledFor: number): void => {
    const now = options.now();
    if (!deferredLastCheck && now - scheduledFor > SELECTOR_LIVENESS_STALL_TOLERANCE_MS) {
      deferredLastCheck = true;
      for (const entry of watched.values()) {
        entry.deadlineAt = Math.max(entry.deadlineAt, now + SELECTOR_LIVENESS_PING_INTERVAL_MS);
      }
      return;
    }
    deferredLastCheck = false;
    for (const [key, entry] of watched) {
      if (now < entry.deadlineAt) continue;
      const loss: SelectorLivenessLoss = {
        key,
        screenUrl: entry.screenUrl,
        cause: entry.cause,
        sinceLastAnswerMs: now - (entry.lastAnswerAt ?? entry.watchedAt),
        answered: entry.lastAnswerAt !== null
      };
      // One loss ends the session; the owner clears the monitor. Clear
      // here too so a throwing owner cannot make the loss repeat.
      watched.clear();
      stopTimers();
      options.onLost(loss);
      return;
    }
  };

  const scheduleTick = (): void => {
    if (tickTimer !== null || watched.size === 0) return;
    const scheduledFor = options.now() + SELECTOR_LIVENESS_PING_INTERVAL_MS;
    tickTimer = options.setTimer(() => {
      tickTimer = null;
      if (watched.size === 0) return;
      check(scheduledFor);
      if (watched.size === 0) return;
      pingAll();
      scheduleTick();
    }, SELECTOR_LIVENESS_PING_INTERVAL_MS);
  };

  return {
    watch(key, screenUrl): void {
      // Already watched for this snapshot (an Escape probe got there
      // before the reveal): keep its deadline, never extend it.
      if (watched.get(key)?.screenUrl === screenUrl) return;
      const now = options.now();
      const entry: Watched = {
        screenUrl,
        token: `l${++tokenCounter}`,
        watchedAt: now,
        lastAnswerAt: null,
        deadlineAt: now + SELECTOR_LIVENESS_TIMEOUT_MS,
        cause: "timeout"
      };
      watched.set(key, entry);
      options.sendPing(key, { token: entry.token });
      scheduleTick();
    },
    answer(key, payload): boolean {
      const entry = watched.get(key);
      if (entry === undefined || typeof payload !== "object" || payload === null) return false;
      const { token, screenUrl } = payload as { token?: unknown; screenUrl?: unknown };
      if (token !== entry.token || screenUrl !== entry.screenUrl) return false;
      const now = options.now();
      entry.lastAnswerAt = now;
      entry.deadlineAt = now + SELECTOR_LIVENESS_TIMEOUT_MS;
      entry.cause = "timeout";
      return true;
    },
    probe(): void {
      if (watched.size === 0) return;
      const now = options.now();
      const probeDeadline = now + SELECTOR_ESCAPE_PROBE_TIMEOUT_MS;
      for (const entry of watched.values()) {
        // Only an answer to a ping sent after the Escape proves the renderer
        // could have heard it: answers already in flight carry the old token.
        entry.token = `l${++tokenCounter}`;
        if (probeDeadline < entry.deadlineAt) {
          entry.deadlineAt = probeDeadline;
          entry.cause = "escape_probe";
        }
      }
      pingAll();
      if (probeTimer !== null) options.clearTimer(probeTimer);
      probeTimer = options.setTimer(() => {
        probeTimer = null;
        check(probeDeadline);
      }, SELECTOR_ESCAPE_PROBE_TIMEOUT_MS);
    },
    isWatching(key): boolean {
      return watched.has(key);
    },
    clear(): void {
      watched.clear();
      deferredLastCheck = false;
      stopTimers();
    }
  };
}
