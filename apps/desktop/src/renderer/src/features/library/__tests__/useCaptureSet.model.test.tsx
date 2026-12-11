// @vitest-environment jsdom
//
// Model-based concurrency & scaling tests for `useCaptureSet` and
// `createLibraryGroupActions`:
//   1. Scaling (event storm coalescing): N rapid `events:captures:changed`
//      broadcasts while a `library:set` IPC is in flight must coalesce to O(1)
//      (<= 2) IPC calls instead of fanning out to N concurrent calls.
//   2. Concurrency model (`fc.scheduler()`): arbitrary interleavings of
//      `trashSetMemberById`, `removeSetMemberById`, and `ungroupSetById`
//      against an authoritative in-memory store must serialize through
//      `runExclusiveCaptureMutation`, never navigate to a trashed capture,
//      and never leave a stale `set_count >= 2` record retained after the set
//      dissolves or shrinks.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import fc from "fast-check";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import { EVENT_CHANNELS, type CaptureRecord } from "@pwrsnap/shared";
import {
  createLatestTimelineJumpRunner,
  createLibraryGroupActions,
  preserveRetainedSetSummary,
  synthesizeCollapsedGroupRecord,
  useCaptureSet
} from "../useCaptureSet";
import { mergeOpenedLiveRecords } from "../library-records";
import type { LibraryAction, LibraryView } from "../library-view";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let host: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  host?.remove();
  host = null;
  root = null;
});

function makeMember(id: string, index: number, setId: string | null = "set_model_01"): CaptureRecord {
  return {
    id,
    kind: "image",
    captured_at: `2026-11-20T12:00:${String(index).padStart(2, "0")}.000Z`,
    legacy_src_path: null,
    bundle_path: `/tmp/${id}.pwrsnap`,
    flat_png_path: `/tmp/${id}.png`,
    bundle_modified_at: null,
    bundle_format_version: 2,
    bundle_edits_version: 0,
    width_px: 800,
    height_px: 600,
    device_pixel_ratio: 2,
    byte_size: 20_000,
    sha256: `sha_${id}`,
    source_app_bundle_id: "com.example.demo",
    source_app_name: "Demo App",
    source_window_title: null,
    edits_version: 0,
    has_alpha: false,
    deleted_at: null,
    set_id: setId,
    set_index: setId === null ? null : index
  };
}

describe("useCaptureSet — scaling: burst captures-changed event coalescing", () => {
  test.each([10, 20, 40])(
    "coalesces a burst of %i captures-changed events into at most 2 library:set IPC calls",
    async (burstSize) => {
      const listeners = new Map<string, Set<() => void>>();
      const resolvers: Array<() => void> = [];
      const members = [makeMember("cap_1", 0), makeMember("cap_2", 1)];

      const dispatch = vi.fn((channel: string) => {
        if (channel === "library:set") {
          return new Promise((resolve) => {
            resolvers.push(() => resolve({ ok: true, value: { setId: "set_model_01", members } }));
          });
        }
        return Promise.resolve({ ok: true, value: undefined });
      });

      (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
        dispatch,
        on: (channel: string, cb: () => void) => {
          let set = listeners.get(channel);
          if (set === undefined) {
            set = new Set();
            listeners.set(channel, set);
          }
          set.add(cb);
          return () => set.delete(cb);
        }
      };

      function Harness() {
        useCaptureSet("set_model_01");
        return null;
      }

      host = document.createElement("div");
      document.body.appendChild(host);
      root = createRoot(host);
      await act(async () => {
        root!.render(createElement(Harness));
      });
      // Initial load is in flight (1 call).
      expect(dispatch).toHaveBeenCalledTimes(1);

      // Deliver a burst of `burstSize` captures-changed broadcasts while call 1 is in flight.
      await act(async () => {
        const cbs = listeners.get(EVENT_CHANNELS.capturesChanged) ?? new Set();
        for (let i = 0; i < burstSize; i += 1) {
          for (const cb of cbs) cb();
        }
      });

      // Drain all scheduled IPC replies cleanly.
      while (resolvers.length > 0) {
        const next = resolvers.shift()!;
        await act(async () => {
          next();
        });
      }

      // Bounded O(1): 1 initial + at most 1 coalesced follow-up = 2 total, regardless of burstSize.
      expect(dispatch.mock.calls.length).toBeLessThanOrEqual(2);
    }
  );
});

describe("createLibraryGroupActions — concurrency model against authoritative store", () => {
  type ActionOp =
    | { kind: "trash"; id: string }
    | { kind: "remove"; id: string }
    | { kind: "ungroup" };

  test("overlapping trash, detach, and ungroup actions serialize cleanly and leave selection valid", async () => {
    const memberIds = ["cap_0", "cap_1", "cap_2", "cap_3"];
    const opArb: fc.Arbitrary<ActionOp> = fc.oneof(
      fc.constantFrom(...memberIds).map((id) => ({ kind: "trash" as const, id })),
      fc.constantFrom(...memberIds).map((id) => ({ kind: "remove" as const, id })),
      fc.constant({ kind: "ungroup" as const })
    );

    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(opArb, { minLength: 2, maxLength: 6 }),
        async (s, ops) => {
          const setId = "set_model_01";
          // Authoritative in-memory SQLite oracle.
          const db = new Map<string, CaptureRecord>(
            memberIds.map((id, i) => [id, makeMember(id, i, setId)])
          );
          const standalone = makeMember("cap_solo", 9, null);
          db.set(standalone.id, standalone);

          const liveSetMembers = (): CaptureRecord[] =>
            [...db.values()]
              .filter((r) => r.deleted_at === null && r.set_id === setId)
              .sort((a, b) => (a.set_index ?? 999) - (b.set_index ?? 999));

          const listCollapsed = (): CaptureRecord[] => {
            const live = [...db.values()].filter((r) => r.deleted_at === null);
            const setMembers = live.filter((r) => r.set_id === setId);
            const others = live.filter((r) => r.set_id !== setId);
            const rep = synthesizeCollapsedGroupRecord(setMembers);
            return [...others, ...(rep === null ? [] : [rep])].sort(
              (a, b) => b.captured_at.localeCompare(a.captured_at) || b.id.localeCompare(a.id)
            );
          };

          // Renderer state mirrored in the harness.
          let records: CaptureRecord[] = listCollapsed();
          let openedRecords: CaptureRecord[] = [];
          const captureSetMembersRef = { current: liveSetMembers() };
          const activeSetMemberIdRef: { current: string | null } = { current: "cap_0" };
          const visibleRecordsRef = { current: records };
          const viewRef: { current: LibraryView } = {
            current: {
              kind: "focus",
              selectedRecordId: "cap_3", // newest representative
              returnAnchor: { scrollTop: 0, cellId: "cap_3" }
            }
          };

          // Real FIFO runExclusiveCaptureMutation queue (matching Library.tsx).
          let activeKey: string | null = null;
          const queue: Array<{ key: string; task: () => Promise<void> }> = [];
          const drain = async (): Promise<void> => {
            if (activeKey !== null) return;
            while (queue.length > 0) {
              const job = queue.shift()!;
              activeKey = job.key;
              try {
                await job.task();
              } finally {
                activeKey = null;
              }
            }
          };
          const runExclusiveCaptureMutation = (key: string, task: () => Promise<void>): void => {
            if (activeKey === key || queue.some((j) => j.key === key)) return;
            queue.push({ key, task });
            void drain();
          };

          const dispatch = vi.fn(
            (channel: string, req: { id?: string; captureId?: string; setId?: string }) => {
              if (channel === "library:byId") {
                return s.schedule(Promise.resolve(), `ipc:byId:${req.id}`).then(() => {
                  const row = db.get(req.id!);
                  return { ok: true as const, value: row ? { ...row } : null };
                });
              }
              if (channel === "library:set") {
                return s.schedule(Promise.resolve(), `ipc:set`).then(() => ({
                  ok: true as const,
                  value: { setId: req.setId ?? setId, members: liveSetMembers().map((r) => ({ ...r })) }
                }));
              }
              if (channel === "library:removeFromSet") {
                return s.schedule(Promise.resolve(), `ipc:remove:${req.captureId}`).then(() => {
                  const row = db.get(req.captureId!);
                  if (!row || row.deleted_at !== null || row.set_id !== setId) {
                    return { ok: true as const, value: { setId: null, remainingCount: 0 } };
                  }
                  row.set_id = null;
                  row.set_index = null;
                  const allRemaining = [...db.values()].filter((r) => r.set_id === setId);
                  let unwrappedCaptureId: string | undefined;
                  if (allRemaining.length === 1 && allRemaining[0]!.deleted_at === null) {
                    allRemaining[0]!.set_id = null;
                    allRemaining[0]!.set_index = null;
                    unwrappedCaptureId = allRemaining[0]!.id;
                  }
                  return {
                    ok: true as const,
                    value: {
                      setId,
                      remainingCount: liveSetMembers().length,
                      ...(unwrappedCaptureId !== undefined ? { unwrappedCaptureId } : {})
                    }
                  };
                });
              }
              if (channel === "library:ungroupSet") {
                return s.schedule(Promise.resolve(), `ipc:ungroup`).then(() => {
                  const cleared: string[] = [];
                  for (const row of db.values()) {
                    if (row.set_id === setId && row.deleted_at === null) {
                      row.set_id = null;
                      row.set_index = null;
                      cleared.push(row.id);
                    }
                  }
                  return { ok: true as const, value: { captureIds: cleared } };
                });
              }
              return Promise.resolve({ ok: true as const, value: undefined });
            }
          );

          (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
            dispatch,
            on: () => () => undefined
          };

          const actions = createLibraryGroupActions({
            captureSetMembersRef,
            activeSetMemberIdRef,
            setActiveSetMemberId: (id) => {
              activeSetMemberIdRef.current = id;
            },
            visibleRecordsRef,
            viewRef,
            viewDispatch: (action: LibraryAction) => {
              if (action.type === "NAVIGATE") {
                viewRef.current = { ...viewRef.current, selectedRecordId: action.recordId };
              } else if (action.type === "SELECT_IN_GRID") {
                viewRef.current = { kind: "grid", selectedRecordId: action.recordId };
              }
            },
            refreshLibrary: async () => {
              await s.schedule(Promise.resolve(), "refresh");
              records = listCollapsed();
              visibleRecordsRef.current = records;
            },
            retainOpenedRecord: (rec) => {
              openedRecords = [rec, ...openedRecords.filter((r) => r.id !== rec.id)];
            },
            runExclusiveCaptureMutation,
            holdMutationRecords: () => undefined,
            releaseMutationRecords: () => undefined,
            mutateCaptures: async (_ch, ids) => {
              await s.schedule(Promise.resolve(), `ipc:delete:${ids.join(",")}`);
              for (const id of ids) {
                const row = db.get(id);
                if (row) row.deleted_at = "2026-11-22T00:00:00.000Z";
              }
              return { succeededIds: [...ids], failures: [] };
            },
            navigateAfterSuccessfulDeletes: (deletedIds) => {
              if (
                viewRef.current.selectedRecordId !== null &&
                deletedIds.includes(viewRef.current.selectedRecordId)
              ) {
                const next = listCollapsed()[0]?.id ?? null;
                viewRef.current =
                  next === null
                    ? { kind: "grid", selectedRecordId: null }
                    : { ...viewRef.current, selectedRecordId: next };
              }
            },
            recordSuccessfulDelete: () => undefined,
            mutationFailureMessage: () => "failed",
            setActionError: () => undefined
          });

          // Fire all ops without waiting for captureSetMembersRef to catch up in between
          // (simulating rapid clicks before useCaptureSet finishes refetching!).
          for (const op of ops) {
            if (op.kind === "trash") actions.trashSetMemberById(op.id);
            else if (op.kind === "remove") actions.removeSetMemberById(op.id);
            else actions.ungroupSetById(setId);
          }

          await s.waitFor(
            (async () => {
              while (activeKey !== null || queue.length > 0) {
                await Promise.resolve();
              }
            })()
          );

          // Sync final head list to verify the settled universe state.
          records = listCollapsed();
          const universe = mergeOpenedLiveRecords(records, openedRecords);
          const selectedId = viewRef.current.selectedRecordId;
          if (selectedId !== null) {
            const dbRow = db.get(selectedId);
            // Selected record must NEVER be a trashed capture!
            expect(dbRow?.deleted_at).toBeNull();
            // Selected record must EXIST in the rendered universe (no stale Focus bail!).
            const inUniverse = universe.find((r) => r.id === selectedId);
            expect(inUniverse).toBeDefined();
            // Its collapsed group count must agree with the authoritative DB!
            const liveInSet = liveSetMembers();
            if (dbRow?.set_id === setId && liveInSet.length >= 2) {
              expect(inUniverse!.set_count).toBe(liveInSet.length);
            } else {
              expect(inUniverse!.set_count).toBeUndefined();
            }
          }
        }
      ),
      { numRuns: 60 }
    );
  });

  test("regression: rapid [trash(cap_3), trash(cap_0), trash(cap_2)] never navigates to trashed cap_3", async () => {
    const setId = "set_model_01";
    const db = new Map<string, CaptureRecord>([
      ["cap_0", makeMember("cap_0", 0, setId)],
      ["cap_1", makeMember("cap_1", 1, setId)],
      ["cap_2", makeMember("cap_2", 2, setId)],
      ["cap_3", makeMember("cap_3", 3, setId)]
    ]);
    const liveSetMembers = (): CaptureRecord[] =>
      [...db.values()]
        .filter((r) => r.deleted_at === null && r.set_id === setId)
        .sort((a, b) => (a.set_index ?? 999) - (b.set_index ?? 999));

    const captureSetMembersRef = { current: liveSetMembers() };
    const activeSetMemberIdRef: { current: string | null } = { current: "cap_0" };
    const visibleRecordsRef = { current: [synthesizeCollapsedGroupRecord(liveSetMembers())!] };
    const viewRef: { current: LibraryView } = {
      current: { kind: "focus", selectedRecordId: "cap_3", returnAnchor: { scrollTop: 0, cellId: "cap_3" } }
    };

    let activeKey: string | null = null;
    const queue: Array<{ key: string; task: () => Promise<void> }> = [];
    const drain = async (): Promise<void> => {
      if (activeKey !== null) return;
      while (queue.length > 0) {
        const job = queue.shift()!;
        activeKey = job.key;
        try {
          await job.task();
        } finally {
          activeKey = null;
        }
      }
    };

    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch: vi.fn(async (channel: string) => {
        if (channel === "library:set") {
          return { ok: true, value: { setId, members: liveSetMembers().map((r) => ({ ...r })) } };
        }
        return { ok: true, value: undefined };
      }),
      on: () => () => undefined
    };

    const actions = createLibraryGroupActions({
      captureSetMembersRef,
      activeSetMemberIdRef,
      setActiveSetMemberId: (id) => {
        activeSetMemberIdRef.current = id;
      },
      visibleRecordsRef,
      viewRef,
      viewDispatch: (action: LibraryAction) => {
        if (action.type === "NAVIGATE") {
          viewRef.current = { ...viewRef.current, selectedRecordId: action.recordId };
        }
      },
      refreshLibrary: async () => undefined,
      retainOpenedRecord: () => undefined,
      runExclusiveCaptureMutation: (key, task) => {
        if (activeKey === key || queue.some((j) => j.key === key)) return;
        queue.push({ key, task });
        void drain();
      },
      holdMutationRecords: () => undefined,
      releaseMutationRecords: () => undefined,
      mutateCaptures: async (_ch, ids) => {
        for (const id of ids) {
          const row = db.get(id);
          if (row) row.deleted_at = "2026-11-22T00:00:00.000Z";
        }
        return { succeededIds: [...ids], failures: [] };
      },
      navigateAfterSuccessfulDeletes: () => undefined,
      recordSuccessfulDelete: () => undefined,
      mutationFailureMessage: () => "failed",
      setActionError: () => undefined
    });

    actions.trashSetMemberById("cap_3");
    actions.trashSetMemberById("cap_0");
    actions.trashSetMemberById("cap_2");
    while (activeKey !== null || queue.length > 0) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(viewRef.current.selectedRecordId).toBe("cap_1");
    expect(db.get(viewRef.current.selectedRecordId!)?.deleted_at).toBeNull();
  });
});

describe("createLatestTimelineJumpRunner & preserveRetainedSetSummary — concurrency & off-page revalidation", () => {
  test("out-of-order async jump completions never let an earlier jump hijack selection or retain a stale record", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.scheduler(),
        fc.array(fc.constantFrom("cap_off_a", "cap_off_b", "cap_off_c"), { minLength: 2, maxLength: 5 }),
        async (s, jumpIds) => {
          const byIdStore = new Map<string, CaptureRecord>([
            ["cap_off_a", makeMember("cap_off_a", 0, null)],
            ["cap_off_b", makeMember("cap_off_b", 1, "set_off_b")],
            ["cap_off_b2", makeMember("cap_off_b2", 2, "set_off_b")],
            ["cap_off_c", makeMember("cap_off_c", 3, null)]
          ]);

          (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
            dispatch: vi.fn((channel: string, req: { id?: string; setId?: string }) => {
              if (channel === "library:byId") {
                return s.schedule(Promise.resolve(), `byId:${req.id}`).then(() => ({
                  ok: true,
                  value: byIdStore.get(req.id!) ?? null
                }));
              }
              if (channel === "library:set") {
                return s.schedule(Promise.resolve(), `set:${req.setId}`).then(() => ({
                  ok: true,
                  value: {
                    setId: req.setId,
                    members: [byIdStore.get("cap_off_b")!, byIdStore.get("cap_off_b2")!]
                  }
                }));
              }
              return Promise.resolve({ ok: true, value: undefined });
            }),
            on: () => () => undefined
          };

          const recordsRef = { current: [] as CaptureRecord[] };
          const retained: string[] = [];
          const resolved: Array<{ timelineId: string; memberId: string | null }> = [];
          const runner = createLatestTimelineJumpRunner(recordsRef, (rec) => {
            retained.push(rec.id);
          });

          const runs = jumpIds.map((id) =>
            runner.run(id, (target) => {
              resolved.push(target);
            })
          );
          await s.waitFor(Promise.all(runs));

          const lastJump = jumpIds[jumpIds.length - 1]!;
          const expectedTimelineId = lastJump === "cap_off_b" ? "cap_off_b2" : lastJump;
          const expectedMemberId = lastJump === "cap_off_b" ? "cap_off_b" : null;
          // At most one commit (the latest jump), and it must match the last jump target.
          expect(resolved).toEqual([{ timelineId: expectedTimelineId, memberId: expectedMemberId }]);
          expect(retained[retained.length - 1]).toBe(expectedTimelineId);
        }
      ),
      { numRuns: 50 }
    );
  });

  test("preserveRetainedSetSummary keeps collapsed-group metadata on matching set_id and drops it after ungroup", () => {
    const rep = synthesizeCollapsedGroupRecord([
      makeMember("cap_0", 0, "set_off"),
      makeMember("cap_1", 1, "set_off")
    ])!;
    // Simulated `library:byId` reply after an annotation edit: edits_version bumped, set_count omitted.
    const editedRaw: CaptureRecord = {
      ...makeMember("cap_1", 1, "set_off"),
      edits_version: 3
    };
    const preserved = preserveRetainedSetSummary(rep, editedRaw);
    expect(preserved.edits_version).toBe(3);
    expect(preserved.set_count).toBe(2);
    expect(preserved.set_preview).toEqual(rep.set_preview);

    // Simulated `library:byId` reply after ungroup: set_id is null.
    const ungroupedRaw: CaptureRecord = {
      ...makeMember("cap_1", 1, null),
      edits_version: 3
    };
    const afterUngroup = preserveRetainedSetSummary(rep, ungroupedRaw);
    expect(afterUngroup.set_id).toBeNull();
    expect(afterUngroup.set_count).toBeUndefined();
    expect(afterUngroup.set_preview).toBeUndefined();
  });
});
