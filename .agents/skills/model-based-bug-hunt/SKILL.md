---
name: model-based-bug-hunt
description: Hunt PwrSnap bugs with model-based testing (MBT). Use for bugs in rule-heavy logic, state machines, concurrency, caches, or persisted state, or when asked to search for more failing sequences.
---

# Model-based bug hunting

Read [PwrSnap's property, model and oracle testing guide](../../../docs/property-model-oracle-testing.md) for test placement, renderer requirements, and CI budgets.

## Reproduce, then widen the search

1. **State the broken promise.** Take it from the product contract or the user's report. Write the smallest property, model, or oracle test that exercises it. Confirm the intended assertion fails on pre-fix code before changing the implementation.
2. **Exercise the path where the symptom appears.** Keep the real state owner and relevant consumers in the fixture. A renderer hook test can use a strict command bus fake, including schema checks and failure responses. For persistence behavior, use a real temporary SQLite database, bundle, or settings file as the oracle. Use fresh state per replay and release resources even when an assertion fails.
3. **Generate legal operations and their ordering.** Start from a reachable state and generate what a user, process, or OS can deliver. Include valid duplicates, stale completions, cancellations, rejections, and overlapping calls where relevant. Put those choices in the generated input so they survive shrinking. Use `fc.commands` for stateful operations and `fc.scheduler` or controlled promises for async ordering. Constrain an impossible case at generation or through a documented command precondition.
4. **Check an independent oracle after each observable step.** A model of editor undo can store snapshots of documents the user saw. A bundle rewrite can compare the saved layers and untouched metadata. Compare the affected read paths together when they must agree. Await the relevant IPC reply, event, or render boundary, and assert at that boundary. Use `await act(async () => { ... })` for each renderer interaction and teardown. To test two calls issued from the same render, invoke both on the same API object inside one `act`.
5. **Search beyond the report locally.** Increase run counts and force sequences to reach the sizes or transitions of interest. In fast-check, `maxLength` caps generated lengths. Set `minLength` or `size: "max"` when long sequences matter. For scheduler tests, schedule leaf steps so one scheduled step cannot deadlock waiting for another. Capture the reported seed and shrink path to replay a failure with `fc.assert`.
6. **Keep the regression reproducible.** Pin each distinct shrunk counterexample as a named test that uses the model's replay path. Keep the generated test within PwrSnap's CI budget with an unpinned seed. Verify the named cases and the invariant against the pre-fix code and the fix. For retroactive verification, use a scratch checkout of the base with the test applied, or extract the pre-fix module with `git show` into a scratch checkout when the test works across both versions. Confirm the old run reaches the expected assertion.

## Start from an existing model

| Behavior | Example |
| --- | --- |
| Asynchronous edits and undo | [Editor undo/redo model](../../../apps/desktop/src/renderer/src/features/editor/__tests__/useUndoRedo.model.test.ts). Generate edit sessions and same-render double presses. Compare saved layers with the document snapshots. |
| Cache cleanup versus queued writes | [Cache admission model](../../../apps/desktop/src/main/persistence/__tests__/derived-cache-gate.model.test.ts). Hold and release maintenance, delete, and cancel operations. Compare completion states and the files left on disk. |
| Video edit interval math | [Video segment properties](../../../packages/shared/src/__tests__/video-segments-editing.property.test.ts). Compare normalized edits against independent kept-span calculations. |

From the repo root, run one test file with the workspace configuration:

```sh
pnpm test apps/desktop/src/renderer/src/features/editor/__tests__/useUndoRedo.model.test.ts
```

Report the broken promise, the minimized sequence, the expected pre-fix failure, and the passing fix. Identify which boundaries used real components and which delivery or failure cases were modeled.
