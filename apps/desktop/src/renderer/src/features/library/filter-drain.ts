// filter-drain — keeps keyset pagination moving when a CLIENT-SIDE
// facet empties the loaded keyset window.
//
// The grid's only "fetch the next page" trigger is the virtualizer's
// near-tail effect (VirtualizedGrid: `if (lastItem === undefined)
// return`). That effect can never fire when the filtered row set is
// EMPTY, because an empty grid renders no virtual items at all.
//
// That's fine for filters the server applies (include-mode source apps
// drain their own cursor, so `gridHasMore` is false), but type facets
// and EXCLUDE-mode source-app facets are applied client-side over the
// current keyset window. If page 1 contains no videos, for example,
// selecting Videos makes the grid empty and nothing triggers
// `loadMore()` even when later pages contain videos.
//
// So: when a client-side filter is active, more pages exist, no fetch
// is in flight, and NOTHING is visible, pull the next page. Repeat
// until either a row survives the filter or the backend says there is
// nothing left (`hasMore === false`) — that's the loop's termination
// condition, and it is the backend's, not ours.
//
// Tests: __tests__/filter-drain.test.tsx.

import { useCallback, useEffect, useMemo, useRef } from "react";
import type { CaptureRecord } from "@pwrsnap/shared";
import { isSameLocalDay, mapBundleIdToAppId } from "./adapter";
import { sourceAppMatches, type LibraryFilterState } from "./library-filters";

export type FilterDrainState = {
  /** A client-side facet is narrowing the loaded window. False for
   *  server-side filters and neutral facets. */
  readonly active: boolean;
  /** The backend has more pages (`gridHasMore`). */
  readonly hasMore: boolean;
  /** A page fetch is already in flight — don't stack another. */
  readonly isLoadingMore: boolean;
  /** Rows that survived the client-side filter. Zero means the grid is
   *  blank AND the virtualizer has no last item to trigger on. */
  readonly visibleCount: number;
  /** Rows that survived scope selection but have not yet had the
   *  client-side facets applied. A zero here means an unrelated scope
   *  (such as Today) made the page empty, so advancing the keyset could
   *  needlessly scan the entire historical library. */
  readonly candidateCount: number;
};

/** Pure decision: should we pull another page purely to keep the
 *  client-side filter fed? Exported for tests + readability. */
export function shouldDrainForFilter(state: FilterDrainState): boolean {
  if (!state.active) return false;
  if (!state.hasMore) return false;
  if (state.isLoadingMore) return false;
  if (state.candidateCount === 0) return false;
  return state.visibleCount === 0;
}

export type UseFilterDrainInput = FilterDrainState & {
  /** Loaded (unfiltered) row count — re-arms the check after a page
   *  lands, in case the `isLoadingMore` flip is batched away. */
  readonly loadedCount: number;
  readonly matches?: (record: CaptureRecord) => boolean;
  readonly loadMore: (matches?: (record: CaptureRecord) => boolean) => Promise<void>;
};

/**
 * Dispatch `loadMore()` while a client-side filter leaves the grid
 * empty. Self-limiting: each pass flips `isLoadingMore` (and, once the
 * page lands, `loadedCount`), so the effect re-evaluates rather than
 * spinning; it stops as soon as a row survives the filter or `hasMore`
 * goes false.
 */
export function useFilterDrain(input: UseFilterDrainInput): void {
  const { loadedCount, loadMore, matches, ...state } = input;
  const drain = shouldDrainForFilter(state);
  const generation = useRef(0);
  // A different filter or unmount stops the current batch at its next
  // page boundary. The loading flag alone must not cancel its own read.
  useEffect(() => {
    return () => { generation.current++; };
  }, [matches, state.active, state.hasMore, state.visibleCount]);
  useEffect(() => {
    if (!drain) return;
    const mine = generation.current;
    void loadMore(matches && ((row) => mine !== generation.current || matches(row)));
  }, [drain, loadedCount, loadMore, matches]);
}

type LibraryFilterDrainInput = Omit<UseFilterDrainInput, "active" | "candidateCount" | "matches"> & {
  readonly activeFilter: LibraryFilterState;
  readonly universeRecordsRaw: readonly CaptureRecord[];
  readonly isSearchActive: boolean;
  readonly todayDateStr: string;
  readonly trashTotal: number;
};

export function useLibraryFilterDrain(input: LibraryFilterDrainInput): void {
  const { activeFilter, universeRecordsRaw, isSearchActive, todayDateStr, trashTotal, ...paging } = input;
  const { types: visibleTypes, sourceApps: sourceAppFacet, scope } = activeFilter;
  const isTrashView = scope === "trash";
  const isTodayView = scope === "today";

  // Keep pagination alive when a client-side facet filters the loaded
  // keyset window down to nothing. Types and EXCLUDE source-app facets
  // are local over the normal live keyset; the grid's usual load-more
  // trigger is its virtualized near-tail effect, which cannot fire with
  // zero rendered rows. The pre-facet scope count deliberately gates
  // the drain: "Today ∧ not Electron" must not walk every historical
  // page when this page simply has no Today captures.
  // Trash shares this keyset. When all loaded rows are live, only its
  // authoritative count can tell us that there are older rows to restore.
  const captureTypeFacetActive =
    (visibleTypes.images || visibleTypes.videos) &&
    (!visibleTypes.images || !visibleTypes.videos);
  const excludeFacetActive =
    !isTrashView && !isSearchActive && sourceAppFacet.mode === "exclude" && sourceAppFacet.appIds.length > 0;
  const drainCandidateCount = useMemo(() => {
    if (isTrashView) return trashTotal;
    if (isSearchActive) return 0;
    if (!isTodayView) return universeRecordsRaw.length;
    const now = new Date();
    let count = 0;
    for (const record of universeRecordsRaw) {
      if (isSameLocalDay(new Date(record.captured_at), now)) count += 1;
    }
    return count;
    // todayDateStr keeps this calculation aligned with the fixture's
    // day buckets across midnight and time-zone changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isTrashView, trashTotal, isSearchActive, isTodayView, universeRecordsRaw, todayDateStr]);
  const matchesDrain = useCallback((record: CaptureRecord) => {
    if (isTrashView) return record.deleted_at !== null;
    if (record.deleted_at !== null) return false;
    if (record.kind === "image" ? !visibleTypes.images : !visibleTypes.videos) return false;
    if (isTodayView && !isSameLocalDay(new Date(record.captured_at), new Date())) return false;
    return sourceAppMatches(sourceAppFacet, mapBundleIdToAppId(record.source_app_bundle_id));
  }, [isTrashView, isTodayView, visibleTypes, sourceAppFacet]);
  useFilterDrain({
    ...paging,
    matches: matchesDrain,
    active: isTrashView || captureTypeFacetActive || excludeFacetActive,
    candidateCount: drainCandidateCount
  });
}
