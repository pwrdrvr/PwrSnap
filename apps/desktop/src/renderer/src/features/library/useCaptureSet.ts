import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { EVENT_CHANNELS, type CaptureRecord } from "@pwrsnap/shared";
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

export function newestCaptureId(members: readonly CaptureRecord[]): string | null {
  if (members.length === 0) return null;
  return (
    [...members].sort(
      (a, b) => b.captured_at.localeCompare(a.captured_at) || b.id.localeCompare(a.id)
    )[0]?.id ?? null
  );
}

/**
 * Tracks the active collapsed group (`set_id`) and active member for a
 * selected Library timeline record, plus pending selection when Cart saves a
 * new group. Kept outside `useLibraryController` to keep Library's V8 bytecode
 * compact and cohesive.
 */
export function useSelectedCaptureGroup(
  selectedRecord: CaptureRecord | null,
  records: readonly CaptureRecord[],
  viewRef: RefObject<LibraryView>,
  viewDispatch: (action: LibraryAction, options?: { history?: "push" | "replace" }) => void,
  onShowInfo: () => void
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
    setActiveSetMemberId((current) => {
      if (current !== null && captureSet.members.some((member) => member.id === current)) {
        return current;
      }
      return captureSet.members[0]?.id ?? null;
    });
  }, [selectedSetId, captureSet.members]);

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

  const [pendingSelectSetId, setPendingSelectSetId] = useState<string | null>(null);
  const handleCartSavedAsGroup = useCallback(
    (setId: string): void => {
      onShowInfo();
      setPendingSelectSetId(setId);
    },
    [onShowInfo]
  );

  useEffect(() => {
    if (pendingSelectSetId === null) return;
    const match = records.find((record) => record.set_id === pendingSelectSetId);
    if (match === undefined) return;
    setPendingSelectSetId(null);
    const cur = viewRef.current;
    if (cur.kind === "grid") {
      viewDispatch({ type: "SELECT_IN_GRID", recordId: match.id }, { history: "replace" });
    } else {
      viewDispatch({ type: "NAVIGATE", recordId: match.id }, { history: "replace" });
    }
  }, [pendingSelectSetId, records, viewRef, viewDispatch]);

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
    const nextRepresentativeId = newestCaptureId(
      membersAtStart.filter((member) => member.id !== memberId)
    );

    deps.runExclusiveCaptureMutation(`delete-member:${memberId}`, async () => {
      const visibleIdsAtStart = deps.visibleRecordsRef.current.map((record) => record.id);
      deps.holdMutationRecords([memberId]);
      try {
        const outcome = await deps.mutateCaptures("library:delete", [memberId]);
        if (outcome.succeededIds.length > 0) {
          if (deps.viewRef.current.selectedRecordId === memberId && nextRepresentativeId !== null) {
            selectTimelineRecord(deps.viewRef, deps.viewDispatch, nextRepresentativeId);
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
    const nextRepresentativeId = newestCaptureId(
      membersAtStart.filter((member) => member.id !== memberId)
    );

    void dispatch("library:removeFromSet", { captureId: memberId }).then((result) => {
      if (!result.ok) {
        deps.setActionError({
          message: `Couldn’t remove snap from group — ${result.error.message}`
        });
        return;
      }
      if (deps.viewRef.current.selectedRecordId === memberId && nextRepresentativeId !== null) {
        selectTimelineRecord(deps.viewRef, deps.viewDispatch, nextRepresentativeId);
      }
      deps.setActiveSetMemberId(nextMemberId);
    });
  }

  function ungroupSetById(setId: string): void {
    const keepId = deps.activeSetMemberIdRef.current;
    void dispatch("library:ungroupSet", { setId }).then((result) => {
      if (!result.ok) {
        deps.setActionError({
          message: `Couldn’t ungroup captures — ${result.error.message}`
        });
        return;
      }
      if (keepId !== null) {
        selectTimelineRecord(deps.viewRef, deps.viewDispatch, keepId);
      }
    });
  }

  return {
    trashGroupById,
    trashSetMemberById,
    removeSetMemberById,
    ungroupSetById
  };
}
