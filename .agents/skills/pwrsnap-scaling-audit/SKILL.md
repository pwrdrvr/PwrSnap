---
name: pwrsnap-scaling-audit
description: Find quadratic work and fanout in PwrSnap with controlled scaling probes and model-based testing. Use for performance regressions or changes to Library paging, editor gestures, playback, or render work that may grow with history, media size, or event count.
---

# PwrSnap scaling audit

Follow a user action from its entry point through the work it triggers. Name the input dimensions, the unit of work, and the expected bound over the complete action. Scanning all accumulated points on each pointer move looks linear in one event and becomes quadratic across the drag.

## Choose dimensions and work counters

| Path | Dimensions and work to count |
| --- | --- |
| Library open, scroll, and refresh | Vary total captures, loaded pages, visible rows, and the number of changes in a burst. Compare cold open, warm return, and refresh after one capture changes. Count list IPC calls, rows returned or processed, thumbnail requests and decodes, and grid commits. |
| Editor Draw and erase | Vary existing strokes, points per stroke, and samples per drag independently. Include a drag that intersects only a small part of a dense page. Count geometry input points revisited, stroke candidates inspected, and layer writes. Check the preview, final layers, and single-step undo. |
| Video playback and scrub | Vary edit spans, duration, and seek or frame events. Hold display refresh rate and decode settings steady within each series. Count span visits, seeks, and UI commits. Use a Chromium trace when paint, raster, or compositor work is suspected. |
| Bake and export | Vary layer count, output pixel dimensions, kept spans, and queued jobs as applicable. Probe a cold render, a warm hit, and one changed input. Count full-image passes, cache makers invoked, FFmpeg starts, and media bytes processed where observable. Check the output still matches the requested edit. |

## Run two probes on the same path

1. **Explore valid operations.** Use the [model-based bug-hunt skill](../model-based-bug-hunt/SKILL.md) to exercise sequences the user can produce. Compare with an independent result or model and assert a budget at the work boundary where practical. Vary stale updates, overlapping operations, batching, and cache states the path actually supports. Use synthetic fixtures, run bulk exploration locally, and save the exact sequence or full fast-check replay parameters for each failure.
2. **Measure growth.** Replay the same workload at `n`, `2n`, and `4n`, with a starting size large enough to exercise the suspected path. For two dimensions, vary each alone and then both together. Compare the same counters on the base and candidate with matched fixtures, seeds, runtime, delivery schedule, and cache state. Measure across a complete gesture, page sequence, playback window, or export. Keep cold and warm conditions distinct. Use repeated timings or profiles for costs outside your counters, such as SQLite, FFmpeg, Chromium layout, or GPU work.

Keep temporary probes and raw artifacts in an ignored working directory such
as `.local/` or in scratch space. For a live app run, follow the
[profiling guide](../../../docs/agents/profiling.md) and the repository's
native build instructions. Set `PWRSNAP_USER_DATA` and `PWRSNAP_DATA_ROOT` to
separate scratch directories to isolate the app profile and capture library.
Use the [lab workflow](../../../docs/agents/ci-and-e2e.md) for headed desktop
E2E.

For GPU-sensitive probes, leave `PWRSNAP_E2E` unset. Linux E2E mode disables
hardware acceleration. Use a GPU-capable desktop session where PwrSnap's
default profile lock is free, since startup takes the lock before applying
the userData override. Verify hardware rendering and keep the GPU
configuration consistent across the base and candidate.

- For startup, use `PWRSNAP_STARTUP_PROFILE=1` to compare paint milestones and main and renderer costs. The [Library startup investigation](../../../docs/solutions/2026-06-12-library-startup-black-window-profiling.md) shows how to check that a measured cost explains the reported symptom.
- For renderer update churn, use the React DevTools setup in the profiling guide. Use the profiling build for absolute React timings.
- For playback GPU work, use `PWRSNAP_TRACE=1` and compare repeated playback windows with DevTools closed. The [playback investigation](../../../docs/solutions/2026-08-20-video-playback-gpu-process-burn.md) pairs compositor events with process CPU and a paused control.

## Fix and preserve the evidence

Remove repeated work at the boundary that causes it. Check that scoping or batching preserves ordering, cache invalidation, cancellation, and output parity wherever they apply. If the count improves at one layer, check whether the same action now does more work downstream.

Reduce each finding to a named regression and a cheap deterministic property, model, or oracle assertion. Where work counts cover the rule, put those counts in CI and keep wall-clock measurements in the audit. Confirm the assertion fails on the old path and passes on the fix under the [repository test budget](../../../docs/property-model-oracle-testing.md#how-to-write-them).

Report the entry point, fixture sizes, cache and platform conditions, and before/after work counts. Include profiler windows or timing samples when they explain a measured cost. For a suspected cliff that does not reproduce, report the dimensions and states exercised.
