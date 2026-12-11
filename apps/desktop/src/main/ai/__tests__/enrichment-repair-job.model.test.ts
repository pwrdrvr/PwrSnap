// Model test for the enrichment repair runner: every asynchronous answer
// (source check, enqueue, run end, pace sleep) and the user's Stop are
// delivered in an order fast-check chooses. Each capture has a fixed fate,
// and the oracle is that fate: whatever the ordering, the job's counts must
// say what really happened to the captures it reached.
//
// Invariants, checked once the scheduler drains:
//  I1  processed = succeeded + failed + unreadable + skipped, and ≤ total.
//  I2  `skipped` only counts captures that were already repaired or gone
//      (`statusOf`) or that the enqueue no longer found (`not_found`) — never
//      a capture the job simply did not get to before it stopped.
//  I3  A completed job reached every capture, and each count equals the
//      number of captures with that fate.
//  I4  No capture reaches the model twice, no unreadable or gone capture
//      reaches it at all, and nothing is enqueued after the job ended.
//  I5  The failure list names each failed or unreadable capture at most
//      once, with the right reason, and holds every one of them.
//  I6  A finished job has nothing in flight and is not waiting on the pace.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type {
  AiRunStatus,
  EnrichmentRepairCriteria,
  EnrichmentRepairJob,
  PwrSnapError,
  Result
} from "@pwrsnap/shared";

import { EnrichmentRepairRunner, type EnrichmentRepairDeps } from "../enrichment-repair-job";

const CRITERIA: EnrichmentRepairCriteria = {
  statuses: ["failed"],
  since: null,
  until: null,
  apps: { mode: "include", appIds: [] }
};

/** What happens to one capture if the job reaches it. */
type Fate =
  | "ok" // the run completes
  | "runFailed" // the run starts and fails
  | "refused" // the enqueue fails for this capture alone
  | "notFound" // the enqueue says the capture is gone
  | "unreadable" // its source cannot be read
  | "gone" // statusOf says it is gone before its turn
  | "stop"; // the enqueue says AI was turned off: the job ends

const FATES: readonly Fate[] = ["ok", "runFailed", "refused", "notFound", "unreadable", "gone", "stop"];

type Scenario = {
  fates: Fate[];
  concurrency: number;
  intervalMs: number;
  /** Press Stop once, at a point the scheduler picks. */
  cancel: boolean;
};

const scenarioArb: fc.Arbitrary<Scenario> = fc.record({
  fates: fc.array(fc.constantFrom(...FATES), { minLength: 1, maxLength: 10 }),
  concurrency: fc.integer({ min: 1, max: 4 }),
  intervalMs: fc.constantFrom(0, 3_000),
  cancel: fc.boolean()
});

function fail(code: string): Result<never, PwrSnapError> {
  return { ok: false, error: { kind: "validation", code, message: `${code} message` } };
}

async function replay(s: fc.Scheduler, scenario: Scenario): Promise<void> {
  const ids = scenario.fates.map((_, i) => `c${i}`);
  const fateOf = new Map(ids.map((id, i) => [id, scenario.fates[i]!]));
  const published: Array<EnrichmentRepairJob | null> = [];
  const dispatched: string[] = [];
  /** Set once the job reports a terminal state. */
  let endedAt: number | null = null;
  const enqueuedAfterEnd: string[] = [];
  let clock = Date.parse("2026-10-07T12:00:00.000Z");

  const deps: EnrichmentRepairDeps = {
    listCaptureIds: () => [...ids],
    statusOf: (id) => (fateOf.get(id) === "gone" ? "gone" : "failed"),
    checkSource: (id) =>
      s.schedule(Promise.resolve(fateOf.get(id) === "unreadable" ? `cannot read ${id}` : null), `check ${id}`),
    describe: () => ({ kind: "image", capturedAt: "2026-10-07T11:00:00.000Z", appName: "App", windowTitle: null }),
    dispatchIntervalMs: async () => scenario.intervalMs,
    enrich: (id) => {
      dispatched.push(id);
      if (endedAt !== null) enqueuedAfterEnd.push(id);
      const fate = fateOf.get(id);
      const answer: Result<{ runId: string }, PwrSnapError> =
        fate === "refused"
          ? fail("enqueue_failed")
          : fate === "notFound"
            ? fail("not_found")
            : fate === "stop"
              ? fail("ai_disabled")
              : { ok: true, value: { runId: `run-${id}` } };
      return s.schedule(Promise.resolve(answer), `enqueue ${id}`);
    },
    cancelRun: async () => undefined,
    waitForRun: (runId, signal) =>
      new Promise((resolve) => {
        const id = runId.slice("run-".length);
        const status: AiRunStatus = fateOf.get(id) === "runFailed" ? "failed" : "completed";
        signal.addEventListener("abort", () => resolve(null), { once: true });
        void s
          .schedule(Promise.resolve({ status, error: status === "failed" ? "boom" : null }), `end ${id}`)
          .then(resolve);
      }),
    publish: (job) => {
      published.push(job);
      if (job !== null && job.state !== "running" && endedAt === null) endedAt = published.length;
    },
    sleep: (ms, signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        void s.schedule(Promise.resolve(), `sleep ${ms}`).then(() => {
          clock += ms;
          resolve();
        });
      }),
    now: () => clock,
    newId: () => "job-1"
  };

  const runner = new EnrichmentRepairRunner(deps);
  const started = runner.start(CRITERIA, scenario.concurrency);
  expect(started).not.toBeNull();
  if (scenario.cancel) {
    void s.schedule(Promise.resolve(), "Stop").then(() => runner.cancel("job-1"));
  }
  // The runner schedules its next answer a few microtask hops after the
  // last one resolves, so drain until a full event-loop turn adds nothing.
  for (let round = 0; round < 1_000; round += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
    if (s.count() === 0) break;
    await s.waitOne();
  }
  expect(s.count()).toBe(0);

  const job = runner.status()!;
  const count = (fate: Fate): number => scenario.fates.filter((f) => f === fate).length;

  // I1
  expect(job.processed).toBe(job.succeeded + job.failed + job.unreadable + job.skipped);
  expect(job.processed).toBeLessThanOrEqual(job.total);
  // I2
  expect(job.skipped).toBeLessThanOrEqual(count("gone") + count("notFound"));
  // I3
  expect(job.state).not.toBe("running");
  if (job.state === "completed") {
    expect(job.processed).toBe(ids.length);
    expect(job.succeeded).toBe(count("ok"));
    expect(job.failed).toBe(count("runFailed") + count("refused"));
    expect(job.unreadable).toBe(count("unreadable"));
    expect(job.skipped).toBe(count("gone") + count("notFound"));
  }
  if (job.state === "stopped") expect(dispatched.some((id) => fateOf.get(id) === "stop")).toBe(true);
  // I4
  expect(new Set(dispatched).size).toBe(dispatched.length);
  expect(dispatched.filter((id) => ["unreadable", "gone"].includes(fateOf.get(id)!))).toEqual([]);
  expect(enqueuedAfterEnd).toEqual([]);
  // I5
  const listed = job.failures.map((f) => f.captureId);
  expect(new Set(listed).size).toBe(listed.length);
  expect(listed.length).toBe(job.failed + job.unreadable);
  for (const failure of job.failures) {
    const fate = fateOf.get(failure.captureId);
    expect(failure.reason).toBe(fate === "unreadable" ? "unreadable" : "failed");
    expect(["runFailed", "refused", "unreadable"]).toContain(fate);
  }
  // I6
  expect(job.inFlight).toEqual([]);
  expect(job.waitingUntil).toBeNull();
}

describe("EnrichmentRepairRunner model", () => {
  test("counts what happened to each capture, in any delivery order", async () => {
    await fc.assert(
      fc.asyncProperty(fc.scheduler(), scenarioArb, (s, scenario) => replay(s, scenario)),
      { numRuns: 300 }
    );
  });
});
