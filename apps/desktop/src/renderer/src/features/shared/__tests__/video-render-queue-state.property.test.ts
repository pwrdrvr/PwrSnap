import fc from "fast-check";
import { describe, expect, test } from "vitest";
import type { VideoPreset } from "@pwrsnap/shared";
import {
  buildRenderCoordKey,
  formatExcludedMp4AudioBanner,
  INITIAL_RENDER_QUEUE_STATE,
  isRenderJobActive,
  planEnqueueDecision,
  renderQueueReducer,
  resolveExcludedMp4AudioWarning,
  summarizeRenderQueue,
  withAudioLabelInDetail,
  type RenderQueueJobCoords,
  type RenderQueueState
} from "../video-render-queue-state";

const formatArb = fc.constantFrom<"gif" | "mp4">("gif", "mp4");
const presetArb = fc.constantFrom<VideoPreset>("low", "med", "high");

describe("video-render-queue-state properties and model", () => {
  test("a changed edit, preset, format, or MP4 audio selection always produces a distinct coordKey", () => {
    const base: RenderQueueJobCoords = {
      captureId: "cap-1",
      format: "mp4",
      preset: "high",
      range: { start: 0, end: 120 },
      segments: [
        { start: 0, end: 40 },
        { start: 50, end: 120 }
      ],
      audio: { includeMicrophone: true, includeSystemAudio: false }
    };
    const baseKey = buildRenderCoordKey(base);

    expect(buildRenderCoordKey({ ...base, preset: "med" })).not.toBe(baseKey);
    expect(buildRenderCoordKey({ ...base, format: "gif" })).not.toBe(baseKey);
    expect(buildRenderCoordKey({ ...base, range: { start: 0, end: 119.5 } })).not.toBe(baseKey);
    expect(
      buildRenderCoordKey({
        ...base,
        segments: [
          { start: 0, end: 40 },
          { start: 51, end: 120 }
        ]
      })
    ).not.toBe(baseKey);
    expect(
      buildRenderCoordKey({
        ...base,
        audio: { includeMicrophone: false, includeSystemAudio: false }
      })
    ).not.toBe(baseKey);
    expect(buildRenderCoordKey(base, "avatar-v2")).not.toBe(buildRenderCoordKey(base, "avatar-v1"));
  });

  test("stale runIds from cancelled or retried jobs can never overwrite newer attempts", () => {
    fc.assert(
      fc.property(formatArb, presetArb, fc.double({ min: 0, max: 1, noNaN: true }), (format, preset, ratio) => {
        const coords: RenderQueueJobCoords = {
          captureId: "cap-stale",
          format,
          preset,
          range: { start: 0, end: 60 },
          audio: { includeMicrophone: true, includeSystemAudio: false }
        };
        const coordKey = buildRenderCoordKey(coords);
        let state = renderQueueReducer(INITIAL_RENDER_QUEUE_STATE, {
          kind: "enqueue",
          request: {
            id: "job-1",
            runId: "run-1",
            coordKey,
            cacheKey: "ck-1",
            coords,
            captureLabel: "Demo",
            detail: "1512 × 982",
            now: 1
          }
        });
        state = renderQueueReducer(state, { kind: "markCancelling", jobId: "job-1", now: 2 });
        state = renderQueueReducer(state, {
          kind: "complete",
          jobId: "job-1",
          runId: "run-1",
          outcome: "cancelled",
          now: 3
        });
        state = renderQueueReducer(state, {
          kind: "retry",
          jobId: "job-1",
          runId: "run-2",
          now: 4
        });

        // Late progress and terminal completion from run-1 must be ignored.
        const afterLateProgress = renderQueueReducer(state, {
          kind: "progress",
          event: {
            runId: "run-1",
            captureId: "cap-stale",
            format,
            preset,
            phase: "encoding",
            ratio
          },
          now: 5
        });
        expect(afterLateProgress).toEqual(state);

        const afterLateComplete = renderQueueReducer(afterLateProgress, {
          kind: "complete",
          jobId: "job-1",
          runId: "run-1",
          outcome: "ready",
          result: {
            path: "/stale.mp4",
            byteSize: 100,
            widthPx: 1280,
            heightPx: 720,
            durationSec: 60,
            cacheKey: "ck-1"
          },
          now: 6
        });
        expect(afterLateComplete.jobs[0]?.status).toBe("queued");
        expect(afterLateComplete.jobs[0]?.runId).toBe("run-2");
        expect(afterLateComplete.jobs[0]?.result).toBeNull();
      })
    );
  });

  test("random sequences of queue commands preserve queue invariants", () => {
    type Step =
      | { op: "enqueue"; slot: number }
      | { op: "progress"; slot: number; phase: "queued" | "palette" | "encoding" | "finalizing"; ratio: number | null }
      | { op: "cancel"; slot: number }
      | { op: "complete"; slot: number; outcome: "ready" | "cancelled" | "failed" }
      | { op: "retry"; slot: number }
      | { op: "expand"; expanded: boolean }
      | { op: "remove"; slot: number }
      | { op: "clearFinished" }
      | { op: "dismiss" };

    const stepArb: fc.Arbitrary<Step> = fc.oneof(
      fc.record({ op: fc.constant("enqueue" as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.record({
        op: fc.constant("progress" as const),
        slot: fc.integer({ min: 0, max: 3 }),
        phase: fc.constantFrom("queued" as const, "palette" as const, "encoding" as const, "finalizing" as const),
        ratio: fc.option(fc.double({ min: 0, max: 1.5, noNaN: true }), { nil: null })
      }),
      fc.record({ op: fc.constant("cancel" as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.record({
        op: fc.constant("complete" as const),
        slot: fc.integer({ min: 0, max: 3 }),
        outcome: fc.constantFrom("ready" as const, "cancelled" as const, "failed" as const)
      }),
      fc.record({ op: fc.constant("retry" as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.record({ op: fc.constant("expand" as const), expanded: fc.boolean() }),
      fc.record({ op: fc.constant("remove" as const), slot: fc.integer({ min: 0, max: 3 }) }),
      fc.constant({ op: "clearFinished" as const }),
      fc.constant({ op: "dismiss" as const })
    );

    const presets: readonly VideoPreset[] = ["low", "med", "high", "high"];
    const formats: readonly ("gif" | "mp4")[] = ["mp4", "mp4", "mp4", "gif"];

    fc.assert(
      fc.property(fc.array(stepArb, { minLength: 1, maxLength: 60 }), (steps) => {
        let state: RenderQueueState = INITIAL_RENDER_QUEUE_STATE;
        let seq = 0;

        for (const step of steps) {
          seq += 1;
          if (step.op === "enqueue") {
            const coords: RenderQueueJobCoords = {
              captureId: "cap-model",
              format: formats[step.slot]!,
              preset: presets[step.slot]!,
              range: { start: 0, end: 30 + step.slot },
              audio: { includeMicrophone: true, includeSystemAudio: false }
            };
            const coordKey = buildRenderCoordKey(coords);
            const cacheKey = `ck-${step.slot}`;
            const decision = planEnqueueDecision(
              state,
              { coordKey, cacheKey },
              `job-${seq}`,
              `run-${seq}`
            );
            state = renderQueueReducer(state, {
              kind: "enqueue",
              request: {
                id: decision.jobId,
                runId: decision.action === "start" ? decision.runId : `run-${seq}`,
                coordKey,
                cacheKey,
                coords,
                captureLabel: "Clip",
                detail: "Detail",
                now: seq
              }
            });
          } else if (step.op === "progress") {
            const target = state.jobs.find((j) => j.cacheKey === `ck-${step.slot}`);
            if (target) {
              state = renderQueueReducer(state, {
                kind: "progress",
                event: {
                  runId: target.runId,
                  captureId: target.coords.captureId,
                  format: target.coords.format,
                  preset: target.coords.preset,
                  phase: step.phase,
                  ratio: step.ratio
                },
                now: seq
              });
            }
          } else if (step.op === "cancel") {
            const target = state.jobs.find((j) => j.cacheKey === `ck-${step.slot}`);
            if (target) {
              state = renderQueueReducer(state, {
                kind: "markCancelling",
                jobId: target.id,
                now: seq
              });
            }
          } else if (step.op === "complete") {
            const target = state.jobs.find((j) => j.cacheKey === `ck-${step.slot}`);
            if (target) {
              if (step.outcome === "ready") {
                state = renderQueueReducer(state, {
                  kind: "complete",
                  jobId: target.id,
                  runId: target.runId,
                  outcome: "ready",
                  result: {
                    path: `/out-${step.slot}.mp4`,
                    byteSize: 1024,
                    widthPx: 1280,
                    heightPx: 720,
                    durationSec: 30,
                    cacheKey: `ck-${step.slot}`
                  },
                  now: seq
                });
              } else if (step.outcome === "cancelled") {
                state = renderQueueReducer(state, {
                  kind: "complete",
                  jobId: target.id,
                  runId: target.runId,
                  outcome: "cancelled",
                  now: seq
                });
              } else {
                state = renderQueueReducer(state, {
                  kind: "complete",
                  jobId: target.id,
                  runId: target.runId,
                  outcome: "failed",
                  message: "ffmpeg failed",
                  now: seq
                });
              }
            }
          } else if (step.op === "retry") {
            const target = state.jobs.find((j) => j.cacheKey === `ck-${step.slot}`);
            if (target) {
              state = renderQueueReducer(state, {
                kind: "retry",
                jobId: target.id,
                runId: `run-${seq}`,
                now: seq
              });
            }
          } else if (step.op === "expand") {
            state = renderQueueReducer(state, { kind: "setExpanded", expanded: step.expanded });
          } else if (step.op === "remove") {
            const target = state.jobs.find((j) => j.cacheKey === `ck-${step.slot}`);
            if (target) {
              state = renderQueueReducer(state, { kind: "removeJob", jobId: target.id });
            }
          } else if (step.op === "clearFinished") {
            state = renderQueueReducer(state, { kind: "clearFinished" });
          } else {
            state = renderQueueReducer(state, { kind: "dismiss" });
          }

          // Invariants checked after EVERY step:
          // 1. Unique cacheKeys across all retained jobs (dedup invariant).
          const keys = state.jobs.map((j) => j.cacheKey);
          expect(new Set(keys).size).toBe(keys.length);
          // 2. Active jobs are never hidden by dismiss.
          const summary = summarizeRenderQueue(state);
          if (summary.counts.active > 0) {
            expect(summary.visible).toBe(true);
          }
          // 3. Counts sum exactly to total jobs.
          expect(
            summary.counts.queued +
              summary.counts.rendering +
              summary.counts.ready +
              summary.counts.cancelled +
              summary.counts.failed
          ).toBe(state.jobs.length);
          // 4. Progress ratio bounds: active jobs stay in [0, 0.99] or null; ready is 1.
          for (const job of state.jobs) {
            if (isRenderJobActive(job) && job.ratio !== null) {
              expect(job.ratio).toBeGreaterThanOrEqual(0);
              expect(job.ratio).toBeLessThanOrEqual(0.99);
            }
            if (job.status === "ready") {
              expect(job.ratio).toBe(1);
              expect(job.result).not.toBeNull();
            }
            if (job.status === "cancelled" || job.status === "failed") {
              expect(job.cancelling).toBe(false);
            }
          }
          // 5. Compact toast tone ALWAYS aligns with focalJob's status (no green card on a failed focal job).
          if (summary.focalJob !== null) {
            const expectedTone = isRenderJobActive(summary.focalJob)
              ? "active"
              : summary.focalJob.status;
            expect(summary.tone).toBe(expectedTone);
          }
        }
      }),
      { numRuns: 200 }
    );
  });

  test("metricsRevisionByCapture increments independently per capture and on cache invalidation", () => {
    const coordsA: RenderQueueJobCoords = {
      captureId: "cap-A",
      format: "mp4",
      preset: "high",
      range: { start: 0, end: 60 }
    };
    const coordsB: RenderQueueJobCoords = {
      captureId: "cap-B",
      format: "mp4",
      preset: "high",
      range: { start: 0, end: 60 }
    };
    let state = renderQueueReducer(INITIAL_RENDER_QUEUE_STATE, {
      kind: "enqueue",
      request: {
        id: "job-A",
        runId: "run-A",
        coordKey: buildRenderCoordKey(coordsA),
        cacheKey: "ck-A",
        coords: coordsA,
        captureLabel: "A",
        detail: "Detail A",
        now: 1
      }
    });
    state = renderQueueReducer(state, {
      kind: "enqueue",
      request: {
        id: "job-B",
        runId: "run-B",
        coordKey: buildRenderCoordKey(coordsB),
        cacheKey: "ck-B",
        coords: coordsB,
        captureLabel: "B",
        detail: "Detail B",
        now: 2
      }
    });
    state = renderQueueReducer(state, {
      kind: "complete",
      jobId: "job-A",
      runId: "run-A",
      outcome: "ready",
      result: { path: "/a.mp4", byteSize: 100, widthPx: 1280, heightPx: 720, durationSec: 60, cacheKey: "ck-A" },
      now: 3
    });
    state = renderQueueReducer(state, {
      kind: "complete",
      jobId: "job-B",
      runId: "run-B",
      outcome: "ready",
      result: { path: "/b.mp4", byteSize: 100, widthPx: 1280, heightPx: 720, durationSec: 60, cacheKey: "ck-B" },
      now: 4
    });

    // Both captures retained independent revisions (B did not overwrite A).
    expect(state.metricsRevisionByCapture["cap-A"]).toBe(1);
    expect(state.metricsRevisionByCapture["cap-B"]).toBe(1);

    // Cache-invalidating actionError bumps cap-A's revision without touching cap-B.
    state = renderQueueReducer(state, {
      kind: "actionError",
      jobId: "job-A",
      runId: "run-A",
      message: "Cache missing",
      invalidateReady: true,
      now: 5
    });
    expect(state.metricsRevisionByCapture["cap-A"]).toBe(2);
    expect(state.metricsRevisionByCapture["cap-B"]).toBe(1);
    expect(state.jobs.find((j) => j.id === "job-A")?.status).toBe("failed");

    // Mixed ready + failed queue aligns compact tone with failed focalJob.
    const summary = summarizeRenderQueue(state);
    expect(summary.focalJob?.id).toBe("job-A");
    expect(summary.tone).toBe("failed");
    expect(summary.eyebrow).toBe("1 failed · 1 ready");
  });

  test("stale runId actionError and setActionFeedback are ignored after retry", () => {
    const coords: RenderQueueJobCoords = {
      captureId: "cap-guard",
      format: "mp4",
      preset: "high",
      range: { start: 0, end: 60 }
    };
    let state = renderQueueReducer(INITIAL_RENDER_QUEUE_STATE, {
      kind: "enqueue",
      request: {
        id: "job-1",
        runId: "run-1",
        coordKey: buildRenderCoordKey(coords),
        cacheKey: "ck-1",
        coords,
        captureLabel: "Guard",
        detail: "Detail",
        now: 1
      }
    });
    state = renderQueueReducer(state, {
      kind: "complete",
      jobId: "job-1",
      runId: "run-1",
      outcome: "ready",
      result: { path: "/g.mp4", byteSize: 100, widthPx: 1280, heightPx: 720, durationSec: 60, cacheKey: "ck-1" },
      now: 2
    });
    // Retry starts a new runId ("run-2") while a prior Save dialog was still open for "run-1".
    state = renderQueueReducer(state, {
      kind: "retry",
      jobId: "job-1",
      runId: "run-2",
      now: 3
    });

    const afterStaleError = renderQueueReducer(state, {
      kind: "actionError",
      jobId: "job-1",
      runId: "run-1",
      message: "Stale cache error",
      invalidateReady: true,
      now: 4
    });
    expect(afterStaleError).toBe(state);
    expect(afterStaleError.jobs[0]?.status).toBe("queued");
    expect(afterStaleError.jobs[0]?.runId).toBe("run-2");

    const afterStaleFeedback = renderQueueReducer(state, {
      kind: "setActionFeedback",
      jobId: "job-1",
      runId: "run-1",
      feedback: { kind: "saved", label: "Saved" }
    });
    expect(afterStaleFeedback).toBe(state);
    expect(afterStaleFeedback.jobs[0]?.actionFeedback).toBeNull();
  });

  test("resolveExcludedMp4AudioWarning accurately flags omitted recorded tracks across all combinations", () => {
    fc.assert(
      fc.property(
        formatArb,
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (format, recMic, recSys, incMic, incSys) => {
          const warning = resolveExcludedMp4AudioWarning(
            format,
            { microphone: recMic, systemAudio: recSys },
            { includeMicrophone: incMic, includeSystemAudio: incSys }
          );
          const expectedExclMic = format === "mp4" && recMic && !incMic;
          const expectedExclSys = format === "mp4" && recSys && !incSys;

          if (!expectedExclMic && !expectedExclSys) {
            expect(warning).toBeNull();
            return;
          }

          expect(warning).not.toBeNull();
          expect(warning!.excludedMicrophone).toBe(expectedExclMic);
          expect(warning!.excludedSystemAudio).toBe(expectedExclSys);
          const keptAny = (recMic && incMic) || (recSys && incSys);
          expect(warning!.allAudioExcluded).toBe(!keptAny);

          const sidebarMsg = formatExcludedMp4AudioBanner(warning!, "sidebar");
          const activeMsg = formatExcludedMp4AudioBanner(warning!, "active");
          const readyMsg = formatExcludedMp4AudioBanner(warning!, "ready");
          expect(sidebarMsg).toContain(warning!.tracksLabel);
          expect(activeMsg).toContain(warning!.tracksLabel);
          expect(readyMsg).toContain(warning!.tracksLabel);
          if (warning!.allAudioExcluded) {
            expect(sidebarMsg).toContain("muted");
            expect(activeMsg).toContain("muted");
            expect(readyMsg).toContain("muted");
          } else {
            expect(activeMsg).toContain("excluded");
            expect(readyMsg).toContain("excluded");
          }
        }
      )
    );
  });

  test("withAudioLabelInDetail replaces or appends the trailing audio snapshot label", () => {
    expect(
      withAudioLabelInDetail("1440 × 938 · 1:06 · 7 cuts · Muted", {
        includeMicrophone: true,
        includeSystemAudio: false
      })
    ).toBe("1440 × 938 · 1:06 · 7 cuts · Mic");
    expect(
      withAudioLabelInDetail("1440 × 938 · 1:06 · Mic", {
        includeMicrophone: true,
        includeSystemAudio: true
      })
    ).toBe("1440 × 938 · 1:06 · Mic + System");
    expect(
      withAudioLabelInDetail("1440 × 938 · 1:06", {
        includeMicrophone: false,
        includeSystemAudio: true
      })
    ).toBe("1440 × 938 · 1:06 · System audio");
  });
});
