// Background re-run of AI enrichment over captures whose last run failed,
// or that AI never saw.
//
// One job at a time, newest first, at most `concurrency` captures in
// flight. Each capture is enqueued through the dispatcher codex-handlers.ts
// returns (`EnrichmentRepairDispatcher`), which runs the same path as
// `codex:enrich` with one difference: it does not draw on the live
// enrichment budget.
//
// That exemption is why the job paces itself. The operator started
// this job from a preview that said how many snaps it covers, so it is not
// the runaway the token bucket (`AiEnrichmentBudget`) and its circuit
// breaker exist to catch. Sharing the bucket used to leave new captures a
// few tokens of headroom for the length of a re-run, and every capture the
// bucket then refused counted toward the breaker that turns AI OFF. So the
// job never touches the bucket. It paces itself instead: at most one run
// starts per refill interval of the rate limit in force (the user's steady
// rate, without the burst), and the concurrency limit caps what is in
// flight. Every other refusal still applies and ends the job: AI turned
// off, consent missing, or the breaker already tripped by live captures.
//
// The exemption cannot be claimed over the bus. `codex:enrich` always
// spends a token, whatever `triggerSource` a caller names; only this job,
// in the process that registered the codex handlers, holds the dispatcher.
//
// A local model is paced too. A loopback base URL does not make a run free
// (it can be a gateway to a paid API, and a fallback can be a hosted model),
// and PwrSnap does not infer pricing from a URL. A user who wants a backlog
// to go faster raises the rate limit in Settings → AI Features.
//
// Before a capture's turn at the pace, the job checks that its source can
// be read. A snap whose file cannot be read is listed as `unreadable` with
// the reason, never reaches the model, and never holds up the pace: running
// it again cannot help until the file is fixed. A run that starts and fails
// is listed as `failed` with the run's own error. Either way the job says
// WHICH snaps did not come back, not just how many.
//
// The job lives in the process that owns `codex:*` (the agent, when the
// process split is on) and in memory only: a restart forgets it, and the
// boot sweep fails whatever run it had in flight.

import { IterableMapper } from "@shutterstock/p-map-iterable";
import {
  MAX_REPAIR_FAILURES_LISTED,
  type AiRunStatus,
  type EnrichmentRepairCriteria,
  type EnrichmentRepairFailure,
  type EnrichmentRepairFailureSnap,
  type EnrichmentRepairJob,
  type EnrichmentRepairStatus,
  type PwrSnapError,
  type Result
} from "@pwrsnap/shared";

/** Most snaps one repair keeps in flight. A connection's own limit
 *  (Settings → AI Providers) still caps what reaches its endpoint. */
export const MAX_REPAIR_CONCURRENCY = 8;
/** Longest single sleep while waiting out the pace. */
export const MAX_PACE_SLICE_MS = 5_000;

/** Longest failure message a job carries. */
export const MAX_FAILURE_MESSAGE_LENGTH = 300;

/** Enqueue errors that end the job rather than one capture. */
const STOP_CODES: Record<string, string> = {
  ai_disabled: "AI enrichment was turned off.",
  ai_consent_required: "AI enrichment needs consent first.",
  ai_budget_safety_disabled: "AI enrichment was turned off for cost safety.",
  read_failed: "Settings could not be read."
};

export type EnrichmentRepairDeps = {
  listCaptureIds: (criteria: EnrichmentRepairCriteria) => string[];
  statusOf: (captureId: string) => EnrichmentRepairStatus | "other" | "gone";
  /** Null when the capture's source can be read; otherwise why not, as a
   *  sentence for the user. Runs before the pace, so an unreadable file
   *  costs no run and no wait. */
  checkSource: (captureId: string) => Promise<string | null>;
  /** What the failure list names a capture by; null when it is gone. */
  describe: (captureId: string) => EnrichmentRepairFailureSnap | null;
  /** Least time between two starts; read before each one, so a rate-limit
   *  change in Settings applies to the rest of the job. */
  dispatchIntervalMs: () => Promise<number>;
  /** Enqueue one capture outside the live budget. */
  enrich: (captureId: string, stillEligible?: () => boolean) => Promise<Result<{ runId: string }, PwrSnapError>>;
  cancelRun: (runId: string) => Promise<void>;
  /** Resolves with the run's terminal status and error, or null if
   *  `signal` aborts first. */
  waitForRun: (
    runId: string,
    signal: AbortSignal
  ) => Promise<{ status: AiRunStatus; error: string | null } | null>;
  publish: (job: EnrichmentRepairJob | null) => void;
  sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  now: () => number;
  newId: () => string;
};

type ActiveJob = {
  job: EnrichmentRepairJob;
  abort: AbortController;
  /** Run id per capture in flight, for cancel. */
  runs: Map<string, string>;
  /** Serializes "wait for the pace, then dispatch" across workers, so N
   *  workers cannot all start at once. */
  dispatchTail: Promise<unknown>;
  /** When the last run started, for the pace. */
  lastStartAt: number | null;
  /** Set by the first worker that hits a job-ending error. Workers queued
   *  behind it on `dispatchTail` check it before dispatching anything new. */
  stopReason: string | null;
};

type Outcome =
  | { kind: "succeeded" | "skipped" }
  | { kind: "failed" | "unreadable"; captureId: string; message: string }
  | { kind: "stop"; reason: string };

function failureMessage(message: string | null | undefined, fallback: string): string {
  const text = (message ?? "").trim();
  if (text === "") return fallback;
  return text.length > MAX_FAILURE_MESSAGE_LENGTH ? `${text.slice(0, MAX_FAILURE_MESSAGE_LENGTH - 1)}…` : text;
}

export class EnrichmentRepairRunner {
  private active: ActiveJob | null = null;
  /** The current job, or the last finished one until it is dismissed. */
  private latest: EnrichmentRepairJob | null = null;

  constructor(private readonly deps: EnrichmentRepairDeps) {}

  status(): EnrichmentRepairJob | null {
    return this.latest;
  }

  /** Starts a job, or returns null when one is already running. */
  start(criteria: EnrichmentRepairCriteria, concurrency = 1): EnrichmentRepairJob | null {
    if (this.active !== null) return null;
    const ids = this.deps.listCaptureIds(criteria);
    const job: EnrichmentRepairJob = {
      jobId: this.deps.newId(),
      state: "running",
      criteria,
      concurrency: Math.max(1, Math.min(MAX_REPAIR_CONCURRENCY, Math.floor(concurrency))),
      total: ids.length,
      processed: 0,
      succeeded: 0,
      failed: 0,
      unreadable: 0,
      skipped: 0,
      failures: [],
      inFlight: [],
      waitingUntil: null,
      stopReason: null,
      startedAt: this.iso(),
      finishedAt: null
    };
    const active: ActiveJob = {
      job,
      abort: new AbortController(),
      runs: new Map(),
      dispatchTail: Promise.resolve(),
      lastStartAt: null,
      stopReason: null
    };
    this.active = active;
    this.latest = job;
    this.deps.publish(job);
    void this.run(active, ids);
    return job;
  }

  async cancel(jobId: string): Promise<EnrichmentRepairJob | null> {
    const active = this.active;
    if (active === null || active.job.jobId !== jobId) return this.latest;
    const runIds = [...active.runs.values()];
    active.abort.abort();
    this.finish(active, "cancelled", null);
    await Promise.all(runIds.map((runId) => this.deps.cancelRun(runId)));
    return this.latest;
  }

  dismiss(jobId: string): void {
    if (this.latest?.jobId !== jobId || this.active?.job.jobId === jobId) return;
    this.latest = null;
    this.deps.publish(null);
  }

  /** Up to `concurrency` captures at once from one newest-first list. The
   *  source stops yielding once the job is cancelled or has a stop reason,
   *  so nothing new starts after either; results are tallied as each run
   *  finishes, not in list order. */
  private async run(active: ActiveJob, ids: readonly string[]): Promise<void> {
    const { signal } = active.abort;
    function* pending(): Generator<string> {
      for (const captureId of ids) {
        if (signal.aborted || active.stopReason !== null) return;
        yield captureId;
      }
    }
    const runs = new IterableMapper(
      pending(),
      async (captureId): Promise<Outcome | null> => {
        const status = this.deps.statusOf(captureId);
        if (status === "gone" || status === "other" || !active.job.criteria.statuses.includes(status)) {
          return { kind: "skipped" };
        }
        const unreadable = await this.deps.checkSource(captureId);
        if (signal.aborted) return null;
        if (unreadable !== null) {
          return {
            kind: "unreadable",
            captureId,
            message: failureMessage(unreadable, "The snap's file could not be read.")
          };
        }
        const outcome = await this.runOne(active, captureId);
        // Null: the job ended before this capture's turn. It was not
        // started, so it counts toward nothing (the recap shows it as "not
        // started"); `skipped` is only for snaps repaired or gone first.
        if (outcome === null || signal.aborted) return null;
        // Set here, not when the result is read: the mapper may pull the
        // next capture before the loop below sees this one.
        if (outcome.kind === "stop") active.stopReason ??= outcome.reason;
        return outcome;
      },
      { concurrency: active.job.concurrency, maxUnread: active.job.concurrency }
    );
    try {
      for await (const outcome of runs) {
        if (outcome === null || outcome.kind === "stop" || signal.aborted) continue;
        this.update(active, { processed: active.job.processed + 1, ...this.tally(active.job, outcome) });
      }
      if (signal.aborted) return;
      if (active.stopReason !== null) this.finish(active, "stopped", active.stopReason);
      else this.finish(active, "completed", null);
    } catch (error) {
      if (!signal.aborted) {
        this.finish(active, "stopped", error instanceof Error ? error.message : String(error));
      }
    }
  }

  /** Null when the job was cancelled or stopped before this capture
   *  started. */
  private async runOne(active: ActiveJob, captureId: string): Promise<Outcome | null> {
    const { signal } = active.abort;
    const dispatched = await this.dispatchPaced(active, captureId);
    if (dispatched === null) return null;
    if (signal.aborted) {
      // Cancelled while the enqueue was answering: `cancel()` could not see
      // this run, so stop it here rather than leave it running.
      if (dispatched.ok) await this.deps.cancelRun(dispatched.value.runId);
      return null;
    }
    if (!dispatched.ok) {
      const code = dispatched.error.code;
      const stopReason = STOP_CODES[code];
      if (stopReason !== undefined) return { kind: "stop", reason: stopReason };
      return code === "not_found" || code === "repair_skipped"
        ? { kind: "skipped" }
        : {
            kind: "failed",
            captureId,
            message: failureMessage(dispatched.error.message, "The run could not start.")
          };
    }

    const runId = dispatched.value.runId;
    active.runs.set(captureId, runId);
    this.update(active, { inFlight: [...active.job.inFlight, { captureId, startedAt: this.iso() }] });
    const terminal = await this.deps.waitForRun(runId, signal);
    active.runs.delete(captureId);
    this.update(active, { inFlight: active.job.inFlight.filter((run) => run.captureId !== captureId) });
    if (terminal?.status === "completed") return { kind: "succeeded" };
    return {
      kind: "failed",
      captureId,
      message: failureMessage(
        terminal?.error,
        terminal?.status === "cancelled" ? "The run was cancelled." : "The run ended without a result."
      )
    };
  }

  /** A failure is still listed when its capture cannot be described. */
  private describeSafely(captureId: string): EnrichmentRepairFailureSnap | null {
    try {
      return this.deps.describe(captureId);
    } catch {
      return null;
    }
  }

  /** The counters (and failure list) one finished capture moves. */
  private tally(
    job: EnrichmentRepairJob,
    outcome: Exclude<Outcome, { kind: "stop" }>
  ): Partial<EnrichmentRepairJob> {
    switch (outcome.kind) {
      case "succeeded":
        return { succeeded: job.succeeded + 1 };
      case "skipped":
        return { skipped: job.skipped + 1 };
      case "failed":
      case "unreadable": {
        const failure: EnrichmentRepairFailure = {
          captureId: outcome.captureId,
          reason: outcome.kind,
          message: outcome.message,
          snap: this.describeSafely(outcome.captureId)
        };
        const failures =
          job.failures.length < MAX_REPAIR_FAILURES_LISTED ? [...job.failures, failure] : job.failures;
        return outcome.kind === "failed"
          ? { failed: job.failed + 1, failures }
          : { unreadable: job.unreadable + 1, failures };
      }
    }
  }

  /** Wait out the pace, then dispatch, one worker at a time. Null when the
   *  job was cancelled or stopped first. */
  private dispatchPaced(
    active: ActiveJob,
    captureId: string
  ): Promise<Result<{ runId: string }, PwrSnapError> | null> {
    const turn = active.dispatchTail.then(async () => {
      if (active.stopReason !== null) return null;
      await this.waitForPace(active);
      if (active.abort.signal.aborted || active.stopReason !== null) return null;
      // Another run can claim this capture while we check the source,
      // wait for the pace, or await settings inside the dispatcher.
      const stillEligible = (): boolean => {
        if (active.abort.signal.aborted) return false;
        const status = this.deps.statusOf(captureId);
        return status !== "other" && status !== "gone" && active.job.criteria.statuses.includes(status);
      };
      if (!stillEligible()) {
        return {
          ok: false as const,
          error: { kind: "validation" as const, code: "repair_skipped", message: "Capture no longer eligible" }
        };
      }
      const result = await this.deps.enrich(captureId, stillEligible);
      // Only a run that started sets the pace: a refusal sent nothing to
      // the model.
      if (result.ok) active.lastStartAt = this.deps.now();
      return result;
    });
    active.dispatchTail = turn.catch(() => undefined);
    return turn;
  }

  /** Resolves once one interval has passed since the last start. The first
   *  start does not wait. Sleeps in slices and re-reads the interval after
   *  each, so raising the rate limit mid-wait takes effect within a slice
   *  rather than after a full interval (up to a minute at 1/min). */
  private async waitForPace(active: ActiveJob): Promise<void> {
    const lastStartAt = active.lastStartAt;
    if (lastStartAt === null) return;
    const { signal } = active.abort;
    for (;;) {
      const intervalMs = await this.deps.dispatchIntervalMs();
      const waitMs = lastStartAt + intervalMs - this.deps.now();
      if (waitMs <= 0 || signal.aborted) break;
      this.update(active, { waitingUntil: new Date(this.deps.now() + waitMs).toISOString() });
      await this.deps.sleep(Math.min(waitMs, MAX_PACE_SLICE_MS), signal);
    }
    if (active.job.waitingUntil !== null) this.update(active, { waitingUntil: null });
  }

  private finish(
    active: ActiveJob,
    state: EnrichmentRepairJob["state"],
    stopReason: string | null
  ): void {
    if (this.active !== active) return;
    this.update(active, {
      state,
      stopReason,
      inFlight: [],
      waitingUntil: null,
      finishedAt: this.iso()
    });
    this.active = null;
  }

  private update(active: ActiveJob, patch: Partial<EnrichmentRepairJob>): void {
    if (this.active !== active) return;
    active.job = { ...active.job, ...patch };
    this.latest = active.job;
    this.deps.publish(active.job);
  }

  private iso(): string {
    return new Date(this.deps.now()).toISOString();
  }
}
