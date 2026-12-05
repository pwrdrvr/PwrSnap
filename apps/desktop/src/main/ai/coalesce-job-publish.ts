// Coalesces the repair job's broadcasts.
//
// Every runner update publishes the WHOLE job, failure list included (up to
// MAX_REPAIR_FAILURES_LISTED entries, ~70 KB), to every Library window and
// the peer process. A paced job spreads those over its pace. A burst does
// not: snaps whose file cannot be read, or whose enqueue is refused, never
// wait for the pace, so 800 of them sent 802 snapshots (51 MB) to each
// window back to back, each one a React render of the dialog.
//
// A job snapshot is state, not a one-shot intent: only the latest one
// matters. So a quiet period's first update goes out at once, updates inside
// `minIntervalMs` collapse into one trailing send of the latest snapshot,
// and a finished job or a dismissal (`null`) goes out immediately, cancelling
// any trailing send so an older snapshot can never land after it.

import type { EnrichmentRepairJob } from "@pwrsnap/shared";

export const JOB_PUBLISH_INTERVAL_MS = 150;

export type CoalesceClock = {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

const realClock: CoalesceClock = {
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
};

export function coalesceJobPublishes(
  send: (job: EnrichmentRepairJob | null) => void,
  minIntervalMs = JOB_PUBLISH_INTERVAL_MS,
  clock: CoalesceClock = realClock
): (job: EnrichmentRepairJob | null) => void {
  let lastSentAt = Number.NEGATIVE_INFINITY;
  let pending: { job: EnrichmentRepairJob | null } | null = null;
  let timer: unknown = null;

  const flush = (job: EnrichmentRepairJob | null): void => {
    if (timer !== null) {
      clock.clearTimer(timer);
      timer = null;
    }
    pending = null;
    lastSentAt = clock.now();
    send(job);
  };

  return (job) => {
    // A finished job and a dismissal are final for this job: never late.
    if (job === null || job.state !== "running") {
      flush(job);
      return;
    }
    const wait = lastSentAt + minIntervalMs - clock.now();
    if (wait <= 0 && timer === null) {
      flush(job);
      return;
    }
    pending = { job };
    if (timer === null) {
      timer = clock.setTimer(() => {
        timer = null;
        if (pending !== null) flush(pending.job);
      }, Math.max(0, wait));
    }
  };
}
