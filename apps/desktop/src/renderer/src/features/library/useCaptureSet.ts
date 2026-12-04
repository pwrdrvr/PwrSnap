import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  EVENT_CHANNELS,
  type CaptureRecord,
  type CaptureSetPreviewItem
} from "@pwrsnap/shared";
import { dispatch, subscribe } from "../../lib/pwrsnap";
import type { LibraryAction, LibraryView } from "./library-view";

export type CollapsedGroupRecord = CaptureRecord & {
  set_id: string;
  set_count: number;
};

/**
 * True when a timeline record represents a collapsed live group (2+ live
 * members sharing `set_id`). Standalone captures, trashed captures, and
 * unwrapped single-member sets return false.
 */
export function isCollapsedGroupRecord(
  record: CaptureRecord | null
): record is CollapsedGroupRecord {
  return (
    record !== null &&
    record.deleted_at === null &&
    typeof record.set_id === "string" &&
    record.set_id.length > 0 &&
    typeof record.set_count === "number" &&
    record.set_count >= 2
  );
}

/**
 * Pick which member stays active after one member leaves a group (trashed or
 * detached). Advances to the neighbor in the same index slot (or the previous
 * member when removing the last), leaving unrelated selections intact.
 */
export function resolveGroupMemberAfterRemoval(
  members: readonly CaptureRecord[],
  removedId: string,
  currentActiveId: string | null
): string | null {
  const remaining = members.filter((member) => member.id !== removedId);
  if (remaining.length === 0) return null;
  if (currentActiveId !== null && currentActiveId !== removedId) {
    if (remaining.some((member) => member.id === currentActiveId)) {
      return currentActiveId;
    }
  }
  const removedIndex = members.findIndex((member) => member.id === removedId);
  if (removedIndex < 0) return remaining[0]?.id ?? null;
  return remaining[Math.min(removedIndex, remaining.length - 1)]?.id ?? null;
}

export type CaptureSetState = {
  readonly setId: string | null;
  readonly members: CaptureRecord[];
  readonly loading: boolean;
};

/**
 * Live member list for one selected capture set (`set_id`), kept fresh on
 * `events:captures:changed`. Returns an empty list when `setId` is null.
 */
export function useCaptureSet(setId: string | null): CaptureSetState {
  const [state, setState] = useState<CaptureSetState>({
    setId: null,
    members: [],
    loading: false
  });

  useEffect(() => {
    if (setId === null) {
      setState((prev) =>
        prev.setId === null && prev.members.length === 0 && !prev.loading
          ? prev
          : { setId: null, members: [], loading: false }
      );
      return;
    }
    let alive = true;
    let seq = 0;

    const load = (): void => {
      const token = ++seq;
      void dispatch("library:set", { setId }).then((result) => {
        if (!alive || token !== seq) return;
        if (result.ok) {
          setState({ setId, members: result.value.members, loading: false });
        } else {
          setState((prev) => ({ ...prev, setId, loading: false }));
        }
      });
    };

    setState((prev) => ({
      setId,
      members: prev.setId === setId ? prev.members : [],
      loading: true
    }));
    load();

    const unsubscribe = subscribe(EVENT_CHANNELS.capturesChanged, () => {
      load();
    });

    return () => {
      alive = false;
      unsubscribe();
    };
  }, [setId]);

  return state;
}

export function newestCapture(members: readonly CaptureRecord[]): CaptureRecord | null {
  if (members.length === 0) return null;
  return (
    [...members].sort(
      (a, b) => b.captured_at.localeCompare(a.captured_at) || b.id.localeCompare(a.id)
    )[0] ?? null
  );
}

export function newestCaptureId(members: readonly CaptureRecord[]): string | null {
  return newestCapture(members)?.id ?? null;
}

/**
 * Build the collapsed timeline representative record for a live set's ordered
 * member list (`members` ordered by `set_index ASC, captured_at ASC, id ASC`).
 * Mirrors `listCaptures({ collapseSets: true })`:
 * - 2+ members: returns the newest member with `set_count` + up to 3 `set_preview` items.
 * - 1 member: returns an unwrapped standalone copy (no `set_count`/`set_preview`).
 */
export function synthesizeCollapsedGroupRecord(
  members: readonly CaptureRecord[]
): CaptureRecord | null {
  const rep = newestCapture(members);
  if (rep === null) return null;
  if (members.length < 2) {
    const unwrapped: CaptureRecord = { ...rep, set_id: null, set_index: null };
    delete unwrapped.set_count;
    delete unwrapped.set_preview;
    return unwrapped;
  }
  const preview: CaptureSetPreviewItem[] = members.slice(0, 3).map((member) => ({
    id: member.id,
    kind: member.kind,
    edits_version: member.edits_version,
    has_alpha: member.has_alpha
  }));
  return {
    ...rep,
    set_count: members.length,
    set_preview: preview
  };
}

/**
 * Resolve any capture ID (standalone, collapsed group representative,
 * collapsed non-representative member, or off-page capture) to the timeline
 * record ID that exists in the Library universe plus the member ID to focus
 * inside that group (when grouped).
 */
export async function resolveCaptureTimelineTarget(
  captureId: string,
  recordsRef: RefObject<readonly CaptureRecord[]>,
  retainOpenedRecord: (record: CaptureRecord) => void
): Promise<{ timelineId: string; memberId: string | null } | null> {
  const initialRecords = recordsRef.current;
  const direct = initialRecords.find((r) => r.deleted_at === null && r.id === captureId);
  if (direct !== undefined) {
    return {
      timelineId: direct.id,
      memberId: isCollapsedGroupRecord(direct) ? direct.id : null
    };
  }
  const previewRep = initialRecords.find(
    (r) =>
      isCollapsedGroupRecord(r) &&
      r.set_preview?.some((item) => item.id === captureId) === true
  );
  if (previewRep !== undefined) {
    return { timelineId: previewRep.id, memberId: captureId };
  }
  const byId = await dispatch("library:byId", { id: captureId });
  if (!byId.ok || byId.value === null || byId.value.deleted_at !== null) {
    return null;
  }
  const record = byId.value;
  if (typeof record.set_id === "string" && record.set_id.length > 0) {
    const loadedRep = recordsRef.current.find(
      (r) => r.deleted_at === null && r.set_id === record.set_id
    );
    if (loadedRep !== undefined) {
      return { timelineId: loadedRep.id, memberId: record.id };
    }
    const setRes = await dispatch("library:set", { setId: record.set_id });
    if (setRes.ok && setRes.value.members.length >= 2) {
      const rep = synthesizeCollapsedGroupRecord(setRes.value.members);
      if (rep !== null) {
        retainOpenedRecord(rep);
        return { timelineId: rep.id, memberId: record.id };
      }
    }
  }
  retainOpenedRecord(record);
  return { timelineId: record.id, memberId: null };
}

/**
 * Tracks the active collapsed group (`set_id`) and active member for a
 * selected Library timeline record, plus selecting a newly saved Cart group.
 * Kept outside `useLibraryController` to keep Library's V8 bytecode compact
 * and cohesive.
 */
export function useSelectedCaptureGroup(
  selectedRecord: CaptureRecord | null,
  viewRef: RefObject<LibraryView>,
  viewDispatch: (action: LibraryAction, options?: { history?: "push" | "replace" }) => void,
  onShowInfo: () => void,
  refreshLibrary: () => Promise<unknown>,
  retainOpenedRecord: (record: CaptureRecord) => void
) {
  const selectedSetId = isCollapsedGroupRecord(selectedRecord) ? selectedRecord.set_id : null;
  const captureSet = useCaptureSet(selectedSetId);
  const [activeSetMemberId, setActiveSetMemberId] = useState<string | null>(null);
  const captureSetMembersRef = useRef(captureSet.members);
  captureSetMembersRef.current = captureSet.members;
  const activeSetMemberIdRef = useRef(activeSetMemberId);
  activeSetMemberIdRef.current = activeSetMemberId;

  useEffect(() => {
    if (selectedSetId === null) {
      setActiveSetMemberId(null);
      return;
    }
    // Wait until `library:set` for `selectedSetId` finishes loading so an
    // explicit target set via `setActiveSetMemberId(memberId)` (e.g., from
    // `library:open`, Cart jump, or Family selection) is never clobbered by
    // the empty/previous-set `members` array during the loading window.
    if (captureSet.setId !== selectedSetId || captureSet.loading) {
      return;
    }
    setActiveSetMemberId((current) => {
      if (current !== null && captureSet.members.some((member) => member.id === current)) {
        return current;
      }
      return captureSet.members[0]?.id ?? null;
    });
  }, [selectedSetId, captureSet.setId, captureSet.loading, captureSet.members]);

  const activeGroupMembers =
    selectedSetId !== null && captureSet.setId === selectedSetId && captureSet.members.length >= 2
      ? captureSet.members
      : null;

  const activeGroupMemberRecord = useMemo(() => {
    if (activeGroupMembers === null) return null;
    if (activeSetMemberId !== null) {
      const matched = activeGroupMembers.find((member) => member.id === activeSetMemberId);
      if (matched !== undefined) return matched;
    }
    return activeGroupMembers[0] ?? null;
  }, [activeGroupMembers, activeSetMemberId]);

  const handleCartSavedAsGroup = useCallback(
    (setId: string): void => {
      onShowInfo();
      const startSelectedId = viewRef.current.selectedRecordId;
      void (async () => {
        const [setResult] = await Promise.all([
          dispatch("library:set", { setId }),
          refreshLibrary()
        ]);
        // If the user navigated elsewhere while the refresh was in flight,
        // never hijack their new selection.
        if (viewRef.current.selectedRecordId !== startSelectedId) return;
        if (!setResult.ok || setResult.value.members.length === 0) return;
        const rep = synthesizeCollapsedGroupRecord(setResult.value.members);
        if (rep === null) return;
        // Retain covers off-page Cart groups; on-page groups dedupe in
        // `mergeOpenedLiveRecords` against the refreshed head list.
        retainOpenedRecord(rep);
        selectTimelineRecord(viewRef, viewDispatch, rep.id);
      })();
    },
    [onShowInfo, refreshLibrary, retainOpenedRecord, viewRef, viewDispatch]
  );

  return {
    selectedSetId,
    setActiveSetMemberId,
    captureSetMembersRef,
    activeSetMemberIdRef,
    activeGroupMembers,
    activeGroupMemberRecord,
    stageRecord: activeGroupMemberRecord ?? selectedRecord,
    handleCartSavedAsGroup
  };
}

export type GroupMutationOutcome = {
  readonly succeededIds: string[];
  readonly failures: Array<{ id: string; message: string }>;
};

export type GroupActionDeps = {
  readonly captureSetMembersRef: RefObject<readonly CaptureRecord[]>;
  readonly activeSetMemberIdRef: RefObject<string | null>;
  readonly setActiveSetMemberId: (id: string | null) => void;
  readonly visibleRecordsRef: RefObject<readonly CaptureRecord[]>;
  readonly viewRef: RefObject<LibraryView>;
  readonly viewDispatch: (action: LibraryAction, options?: { history?: "push" | "replace" }) => void;
  readonly refreshLibrary: () => Promise<unknown>;
  readonly retainOpenedRecord: (record: CaptureRecord) => void;
  readonly runExclusiveCaptureMutation: (key: string, work: () => Promise<void>) => void;
  readonly holdMutationRecords: (ids: readonly string[]) => void;
  readonly releaseMutationRecords: (ids: readonly string[]) => void;
  readonly mutateCaptures: (
    channel: "library:delete",
    ids: readonly string[]
  ) => Promise<GroupMutationOutcome>;
  readonly navigateAfterSuccessfulDeletes: (
    deletedIds: readonly string[],
    visibleIdsAtStart: readonly string[]
  ) => void;
  readonly recordSuccessfulDelete: (deletedIds: string[]) => void;
  readonly mutationFailureMessage: (
    verb: string,
    failures: ReadonlyArray<{ id: string; message: string }>
  ) => string;
  readonly setActionError: (error: {
    message: string;
    retryLabel?: string;
    retry?: () => void;
  }) => void;
};

function selectTimelineRecord(
  viewRef: RefObject<LibraryView>,
  viewDispatch: GroupActionDeps["viewDispatch"],
  recordId: string
): void {
  const current = viewRef.current;
  if (current.kind === "grid") {
    viewDispatch({ type: "SELECT_IN_GRID", recordId }, { history: "replace" });
  } else {
    viewDispatch({ type: "NAVIGATE", recordId }, { history: "replace" });
  }
}

export function createLibraryGroupActions(deps: GroupActionDeps) {
  function trashGroupById(setId: string, fallbackCaptureId?: string): void {
    deps.runExclusiveCaptureMutation(`group-delete:${setId}`, async () => {
      const visibleIdsAtStart = deps.visibleRecordsRef.current.map((record) => record.id);
      let memberIds: string[] = [];
      const fetched = await dispatch("library:set", { setId });
      if (fetched.ok && fetched.value.members.length > 0) {
        memberIds = fetched.value.members.map((member) => member.id);
      } else if (fallbackCaptureId !== undefined) {
        memberIds = [fallbackCaptureId];
      }
      if (memberIds.length === 0) return;

      deps.holdMutationRecords(memberIds);
      try {
        const outcome = await deps.mutateCaptures("library:delete", memberIds);
        if (outcome.succeededIds.length > 0) {
          deps.navigateAfterSuccessfulDeletes(outcome.succeededIds, visibleIdsAtStart);
          deps.recordSuccessfulDelete(outcome.succeededIds);
        }
        if (outcome.failures.length > 0) {
          deps.setActionError({
            message: deps.mutationFailureMessage("Move group to Trash", outcome.failures),
            retryLabel: "Retry move",
            retry: () => trashGroupById(setId, fallbackCaptureId)
          });
        }
      } finally {
        deps.releaseMutationRecords(memberIds);
      }
    });
  }

  function trashSetMemberById(memberId: string): void {
    const membersAtStart = deps.captureSetMembersRef.current;
    const nextMemberId = resolveGroupMemberAfterRemoval(
      membersAtStart,
      memberId,
      deps.activeSetMemberIdRef.current
    );
    const surviving = membersAtStart.filter((member) => member.id !== memberId);
    const nextRepresentative = synthesizeCollapsedGroupRecord(surviving);

    deps.runExclusiveCaptureMutation(`delete-member:${memberId}`, async () => {
      const visibleIdsAtStart = deps.visibleRecordsRef.current.map((record) => record.id);
      deps.holdMutationRecords([memberId]);
      try {
        const outcome = await deps.mutateCaptures("library:delete", [memberId]);
        if (outcome.succeededIds.length > 0) {
          if (
            deps.viewRef.current.selectedRecordId === memberId &&
            nextRepresentative !== null
          ) {
            // Retain + await refresh BEFORE switching `selectedRecordId` so
            // `nextRepresentative.id` is already in `universeRecords` and
            // Focus mode never bails back to Grid on a transient null lookup.
            deps.retainOpenedRecord(nextRepresentative);
            await deps.refreshLibrary();
            selectTimelineRecord(deps.viewRef, deps.viewDispatch, nextRepresentative.id);
          } else {
            deps.navigateAfterSuccessfulDeletes(outcome.succeededIds, visibleIdsAtStart);
          }
          deps.setActiveSetMemberId(nextMemberId);
          deps.recordSuccessfulDelete(outcome.succeededIds);
        }
        if (outcome.failures.length > 0) {
          deps.setActionError({
            message: deps.mutationFailureMessage("Move to Trash", outcome.failures),
            retryLabel: "Retry move",
            retry: () => trashSetMemberById(memberId)
          });
        }
      } finally {
        deps.releaseMutationRecords([memberId]);
      }
    });
  }

  function removeSetMemberById(memberId: string): void {
    const membersAtStart = deps.captureSetMembersRef.current;
    const nextMemberId = resolveGroupMemberAfterRemoval(
      membersAtStart,
      memberId,
      deps.activeSetMemberIdRef.current
    );
    const surviving = membersAtStart.filter((member) => member.id !== memberId);
    const nextRepresentative = synthesizeCollapsedGroupRecord(surviving);

    void (async () => {
      const result = await dispatch("library:removeFromSet", { captureId: memberId });
      if (!result.ok) {
        deps.setActionError({
          message: `Couldn’t remove snap from group — ${result.error.message}`
        });
        return;
      }
      if (
        deps.viewRef.current.selectedRecordId === memberId &&
        nextRepresentative !== null
      ) {
        deps.retainOpenedRecord(nextRepresentative);
        await deps.refreshLibrary();
        selectTimelineRecord(deps.viewRef, deps.viewDispatch, nextRepresentative.id);
      }
      deps.setActiveSetMemberId(nextMemberId);
    })();
  }

  function ungroupSetById(setId: string): void {
    const keepId = deps.activeSetMemberIdRef.current;
    const membersAtStart = deps.captureSetMembersRef.current;
    const keepMember =
      keepId === null ? null : (membersAtStart.find((m) => m.id === keepId) ?? null);
    void (async () => {
      const result = await dispatch("library:ungroupSet", { setId });
      if (!result.ok) {
        deps.setActionError({
          message: `Couldn’t ungroup captures — ${result.error.message}`
        });
        return;
      }
      if (keepMember !== null) {
        const standalone: CaptureRecord = { ...keepMember, set_id: null, set_index: null };
        delete standalone.set_count;
        delete standalone.set_preview;
        deps.retainOpenedRecord(standalone);
        await deps.refreshLibrary();
        selectTimelineRecord(deps.viewRef, deps.viewDispatch, standalone.id);
      }
    })();
  }

  return {
    trashGroupById,
    trashSetMemberById,
    removeSetMemberById,
    ungroupSetById
  };
}
