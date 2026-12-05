// Model test for the repair job's broadcast coalescer, plus a work-count
// regression for the burst that motivated it.
//
// Invariants over any sequence of publishes and elapsed time:
//  C1  What is sent is a subsequence of what was published, in order.
//  C2  Once timers drain, the last thing sent is the last thing published.
//  C3  A finished job or a dismissal (null) is sent synchronously.
//  C4  Nothing published before a finished job or dismissal is sent after it.
//  C5  Two sends of a running job are at least the interval apart.

import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { EnrichmentRepairJob } from "@pwrsnap/shared";

import { coalesceJobPublishes, type CoalesceClock } from "../coalesce-job-publish";
import { EnrichmentRepairRunner, type EnrichmentRepairDeps } from "../enrichment-repair-job";

const INTERVAL = 150;

function fakeClock(): CoalesceClock & { advance: (ms: number) => void; drain: () => void } {
  let now = 0;
  let nextId = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const runDue = (until: number): void => {
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (due === undefined) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
    }
  };
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++nextId;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (handle) => {
      timers.delete(handle as number);
    },
    advance: (ms) => {
      runDue(now + ms);
      now += ms;
    },
    drain: () => runDue(Number.POSITIVE_INFINITY)
  };
}

function snapshot(seq: number, state: EnrichmentRepairJob["state"]): EnrichmentRepairJob {
  return {
    jobId: "job",
    state,
    criteria: { statuses: ["failed"], since: null, until: null, apps: { mode: "include", appIds: [] } },
    concurrency: 1,
    total: 1_000,
    processed: seq,
    succeeded: seq,
    failed: 0,
    unreadable: 0,
    skipped: 0,
    failures: [],
    inFlight: [],
    waitingUntil: null,
    stopReason: null,
    startedAt: "2026-10-07T12:00:00.000Z",
    finishedAt: state === "running" ? null : "2026-10-07T12:10:00.000Z"
  };
}

type Step = { kind: "running" } | { kind: "finished" } | { kind: "dismiss" } | { kind: "wait"; ms: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.constant<Step>({ kind: "running" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "finished" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "dismiss" }) },
  { weight: 3, arbitrary: fc.integer({ min: 0, max: 400 }).map((ms): Step => ({ kind: "wait", ms })) }
);

describe("coalesceJobPublishes", () => {
  test("model: latest wins, finals are immediate and never overtaken, running sends are spaced", () => {
    fc.assert(
      fc.property(fc.array(stepArb, { maxLength: 60 }), (steps) => {
        const clock = fakeClock();
        /** Published items as indexes into `published`; null jobs tracked by index too. */
        const published: Array<EnrichmentRepairJob | null> = [];
        const sent: Array<{ index: number; at: number }> = [];
        const publish = coalesceJobPublishes(
          (job) => sent.push({ index: published.lastIndexOf(job), at: clock.now() }),
          INTERVAL,
          clock
        );
        let seq = 0;
        for (const step of steps) {
          if (step.kind === "wait") {
            clock.advance(step.ms);
            continue;
          }
          const job =
            step.kind === "dismiss" ? null : snapshot(++seq, step.kind === "finished" ? "completed" : "running");
          published.push(job);
          const before = sent.length;
          publish(job);
          // C3
          if (job === null || job.state !== "running") {
            expect(sent.length).toBe(before + 1);
            expect(sent.at(-1)!.index).toBe(published.length - 1);
          }
        }
        clock.drain();
        // C1
        for (let i = 1; i < sent.length; i += 1) expect(sent[i]!.index).toBeGreaterThan(sent[i - 1]!.index);
        // C2
        if (published.length > 0) expect(sent.at(-1)?.index).toBe(published.length - 1);
        // C4
        published.forEach((job, i) => {
          if (job !== null && job.state === "running") return;
          expect(sent.filter((s) => s.index < i && sent.indexOf(s) > sent.findIndex((t) => t.index === i))).toEqual(
            []
          );
        });
        // C5
        const runningSends = sent.filter((s) => {
          const job = published[s.index];
          return job !== null && job !== undefined && job.state === "running";
        });
        for (let i = 1; i < runningSends.length; i += 1) {
          const gap = runningSends[i]!.at - runningSends[i - 1]!.at;
          // A final in between resets nothing it should not: still spaced.
          expect(gap).toBeGreaterThanOrEqual(INTERVAL);
        }
      }),
      { numRuns: 500 }
    );
  });

  test("a burst of 800 unreadable snaps is a handful of broadcasts, not 802", async () => {
    const clock = fakeClock();
    let broadcasts = 0;
    let bytes = 0;
    let lastSent: EnrichmentRepairJob | null = null;
    const ids = Array.from({ length: 800 }, (_, i) => `c${i}`);
    const deps: EnrichmentRepairDeps = {
      listCaptureIds: () => ids,
      statusOf: () => "failed",
      checkSource: async () => "The image could not be read from its .pwrsnap file.",
      describe: () => ({ kind: "image", capturedAt: "2026-10-07T11:00:00.000Z", appName: "App", windowTitle: null }),
      dispatchIntervalMs: async () => 0,
      enrich: async (id) => ({ ok: true, value: { runId: `run-${id}` } }),
      cancelRun: async () => undefined,
      waitForRun: async () => ({ status: "completed", error: null }),
      publish: coalesceJobPublishes(
        (job) => {
          broadcasts += 1;
          bytes += JSON.stringify({ job }).length;
          lastSent = job;
        },
        INTERVAL,
        clock
      ),
      sleep: async () => undefined,
      now: () => clock.now(),
      newId: () => "job"
    };
    const runner = new EnrichmentRepairRunner(deps);
    runner.start(
      { statuses: ["failed"], since: null, until: null, apps: { mode: "include", appIds: [] } },
      8
    );
    while (runner.status()?.state === "running") await new Promise((resolve) => setImmediate(resolve));
    clock.drain();
    // Uncoalesced, this burst sent 802 snapshots (~51 MB with real messages).
    expect(broadcasts).toBeLessThanOrEqual(3);
    expect(bytes).toBeLessThan(200_000);
    // The final word is the finished job, with every count exact.
    expect(lastSent).toMatchObject({ state: "completed", processed: 800, unreadable: 800 });
  });
});
