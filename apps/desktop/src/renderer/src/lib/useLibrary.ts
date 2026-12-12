// useLibrary — useSyncExternalStore over the captures-changed event
// channel + keyset pagination. StrictMode-safe (no double-subscribe),
// survives renderer re-mounts cleanly.
//
// Snapshot shape:
//   - rows: CaptureRecord[]      // accumulated across loaded pages
//   - appStats / totalLive       // populated from the head-page response
//   - kindStats / trashTotal     // ditto — sidebar Types + Trash counts
//   - hasMore: boolean           // a next cursor is available and paging is enabled
//   - loading, isLoadingMore     // first-fetch vs. successive-page state
//   - loadMore(): Promise<void>  // appends the next page to `rows`
//
// The handler returns appStats / totalLive / kindStats / trashTotal only
// on head-page requests, so we cache them on the snapshot and don't
// refetch on every page.
//
// Note that trashTotal is NOT `rows.filter(deleted).length`: the head
// page is a keyset window over live AND soft-deleted rows intermixed by
// captured_at, so the loaded slice under-counts trash for any library
// bigger than the loaded pages. Same reason the Types rows need
// kindStats rather than a client-side tally.

import { useEffect, useState, useSyncExternalStore } from "react";
import type {
  CaptureRecord,
  LibraryAppStat,
  LibraryCursor,
  LibraryKindStat,
  PwrSnapError,
  Res,
  Result
} from "@pwrsnap/shared";
import { EVENT_CHANNELS } from "@pwrsnap/shared";
import { dispatch, subscribe } from "./pwrsnap";

type Snapshot = {
  loading: boolean;
  isLoadingMore: boolean;
  rows: CaptureRecord[];
  nextCursor: LibraryCursor | null;
  appStats: LibraryAppStat[];
  totalLive: number;
  kindStats: LibraryKindStat[];
  trashTotal: number;
  error: string | null;
  /** Bumps on every refetch — drives useSyncExternalStore. */
  version: number;
};

const initialSnapshot: Snapshot = {
  loading: true,
  isLoadingMore: false,
  rows: [],
  nextCursor: null,
  appStats: [],
  totalLive: 0,
  kindStats: [],
  trashTotal: 0,
  error: null,
  version: 0
};

// Module-level store. The renderer mounts one Library; the singleton
// snapshot survives StrictMode double-mount.
let snapshot: Snapshot = initialSnapshot;
const listeners = new Set<() => void>();

function setSnapshot(next: Snapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

function getSnapshot(): Snapshot {
  return snapshot;
}

function subscribeToStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export type LibraryRefreshSnapshot = {
  readonly totalLive: number;
  readonly trashTotal: number;
};

export type LibraryRefreshResult = Result<LibraryRefreshSnapshot, PwrSnapError>;

type QueuedHeadRefresh = {
  readonly promise: Promise<LibraryRefreshResult>;
  readonly resolve: (result: LibraryRefreshResult) => void;
  isInitial: boolean;
};

let inFlightHead: Promise<LibraryRefreshResult> | null = null;
let headGeneration = 0;
let inFlightMore: Promise<void> | null = null;
let queuedHeadRefresh: QueuedHeadRefresh | null = null;

/** Initial-load retry schedule. The first `library:list` after a fresh
 *  BrowserWindow can race the preload's `contextBridge.exposeInMainWorld`
 *  or land before the bus handler is registered. Both resolve within
 *  ~100ms, but the silent "loading: false, rows: []" state used to
 *  persist until a capture event happened to fire — leaving the user
 *  with a blank Library and no recovery path. Retry briefly on the
 *  first head fetch so a transient failure doesn't strand the UI. */
const INITIAL_RETRY_DELAYS_MS = [80, 250, 800] as const;

/**
 * Refetch the head page. On `events:captures:changed`, this drops
 * any loaded subsequent pages and reloads page 1 — Phase 4+ can
 * upgrade this to a delta-merge that preserves loaded windows; for
 * now, refetch-from-top matches the existing behavior.
 *
 * `isInitial` toggles transient-failure retry. Capture-change refetches
 * skip the retry — if they fail, the next event triggers another one.
 */
function queueHeadRefresh(isInitial: boolean): Promise<LibraryRefreshResult> {
  if (queuedHeadRefresh !== null) {
    queuedHeadRefresh.isInitial ||= isInitial;
    return queuedHeadRefresh.promise;
  }
  let resolve!: (result: LibraryRefreshResult) => void;
  const promise = new Promise<LibraryRefreshResult>((accept) => {
    resolve = accept;
  });
  queuedHeadRefresh = { promise, resolve, isInitial };
  return promise;
}

function refreshTransportError(cause: unknown): PwrSnapError {
  return {
    kind: "unknown",
    code: "library_refresh_failed",
    message: cause instanceof Error ? cause.message : String(cause),
    cause
  };
}

function refetchHead(isInitial = false): Promise<LibraryRefreshResult> {
  if (inFlightHead !== null) {
    // A caller that arrives during an earlier fetch needs the outcome of a
    // FOLLOW-UP fetch, not the stale request already in flight. This matters
    // after mutations: their captures-changed broadcast can start a refresh
    // before the command Result reaches the renderer.
    return queueHeadRefresh(isInitial);
  }
  inFlightHead = (async () => {
    try {
      let result: Awaited<ReturnType<typeof fetchHeadOnce>>;
      try {
        result = await fetchHeadOnce(isInitial);
      } catch (cause) {
        const error = refreshTransportError(cause);
        setSnapshot({
          ...snapshot,
          loading: false,
          error: error.message,
          version: snapshot.version + 1
        });
        return { ok: false, error };
      }
      if (!result.ok) {
        // eslint-disable-next-line no-console
        console.warn("[useLibrary] library:list failed", result.error);
        setSnapshot({
          ...snapshot,
          loading: false,
          error: result.error.message,
          version: snapshot.version + 1
        });
        return { ok: false, error: result.error };
      }
      const { rows, nextCursor, appStats, totalLive, kindStats, trashTotal } = result.value;
      // Any page already requested belongs to the old cursor chain. Let
      // the new head page immediately, even if the old reply is delayed.
      headGeneration++;
      inFlightMore = null;
      const nextTotalLive = totalLive ?? rows.length;
      const nextTrashTotal = trashTotal ?? 0;
      setSnapshot({
        loading: false,
        isLoadingMore: false,
        rows,
        nextCursor,
        appStats: appStats ?? [],
        totalLive: nextTotalLive,
        kindStats: kindStats ?? [],
        trashTotal: nextTrashTotal,
        error: null,
        version: snapshot.version + 1
      });
      return {
        ok: true,
        value: { totalLive: nextTotalLive, trashTotal: nextTrashTotal }
      };
    } finally {
      inFlightHead = null;
      const queued = queuedHeadRefresh;
      queuedHeadRefresh = null;
      if (queued !== null) {
        void refetchHead(queued.isInitial).then(queued.resolve);
      }
    }
  })();
  return inFlightHead;
}

async function fetchHeadOnce(
  isInitial: boolean
): Promise<Awaited<ReturnType<typeof dispatch<"library:list">>>> {
  // includeDeleted: true so the renderer can partition into live + trash
  // lists off the same paginated snapshot. At keyset scale this means
  // soft-deleted rows are intermixed with live rows by captured_at;
  // client-side partitioning still works.
  const req = { limit: 100, includeDeleted: true, collapseSets: true };
  let result = await dispatch("library:list", req);
  if (result.ok || !isInitial) return result;
  // Initial-load retry — small backoff schedule. Logs each retry so a
  // recurring failure leaves a breadcrumb in DevTools.
  for (const delay of INITIAL_RETRY_DELAYS_MS) {
    // eslint-disable-next-line no-console
    console.warn(
      `[useLibrary] initial library:list failed (${result.error.code}); retrying in ${delay}ms`,
      result.error
    );
    await new Promise<void>((resolve) => setTimeout(resolve, delay));
    result = await dispatch("library:list", req);
    if (result.ok) return result;
  }
  return result;
}

type PageMatch = (record: CaptureRecord) => boolean;

async function loadMore(match?: PageMatch): Promise<void> {
  if (inFlightMore !== null) return inFlightMore;
  // Auto-paging effects re-arm as soon as isLoadingMore clears. Pause on
  // failure until a successful refresh establishes a usable cursor again.
  if (snapshot.nextCursor === null || snapshot.error !== null) return;
  const generation = headGeneration;
  const initialCursor = snapshot.nextCursor;
  inFlightMore = (async () => {
    setSnapshot({ ...snapshot, isLoadingMore: true, version: snapshot.version + 1 });
    try {
      // A sparse filter can walk all of history. Double the published
      // prefix at most once per batch, stopping on the first matching page.
      // Ordinary scroll requests still fetch exactly one page.
      const batch: CaptureRecord[] = [];
      let cursor: LibraryCursor | null = initialCursor;
      let error: string | null = null;
      do {
        const result: Result<Res<"library:list">, PwrSnapError> = await dispatch("library:list", {
          cursor, limit: 100, includeDeleted: true, collapseSets: true
        }).catch((cause: unknown) => ({ ok: false as const, error: refreshTransportError(cause) }));
        if (generation !== headGeneration) return;
        if (!result.ok) {
          error = result.error.message;
          break;
        }
        const rows: CaptureRecord[] = result.value.rows;
        batch.push(...rows);
        cursor = result.value.nextCursor;
        if (!match || rows.some(match) || rows.length === 0) break;
      } while (cursor !== null && batch.length < snapshot.rows.length);
      setSnapshot({
        ...snapshot,
        isLoadingMore: false,
        rows: batch.length > 0 ? [...snapshot.rows, ...batch] : snapshot.rows,
        nextCursor: cursor,
        error: error ?? snapshot.error,
        version: snapshot.version + 1
      });
    } finally {
      if (generation === headGeneration) inFlightMore = null;
    }
  })();
  return inFlightMore;
}

let subscribed = false;
function ensureSubscription(): void {
  if (subscribed) return;
  subscribed = true;
  subscribe(EVENT_CHANNELS.capturesChanged, () => {
    void refetchHead();
  });
  // First-ever read: runs the retry backoff on transient failure so
  // a preload/handler race doesn't strand the UI at "loading: false,
  // rows: []" forever.
  void refetchHead(/* isInitial */ true);
  // Cover startup-time writes that can land after the first head
  // request starts but before this renderer has installed its event
  // subscription. The extra once-only read is cheap and keeps the
  // sidebar stats from getting stuck on the empty boot snapshot.
  setTimeout(() => {
    void refetchHead();
  }, 100);
}

export type UseLibraryResult = {
  loading: boolean;
  isLoadingMore: boolean;
  rows: CaptureRecord[];
  hasMore: boolean;
  appStats: LibraryAppStat[];
  totalLive: number;
  kindStats: LibraryKindStat[];
  trashTotal: number;
  error: string | null;
  loadMore: (match?: PageMatch) => Promise<void>;
  refresh: () => Promise<LibraryRefreshResult>;
};

export function useLibrary(): UseLibraryResult {
  const data = useSyncExternalStore(subscribeToStore, getSnapshot, getSnapshot);
  // Ensure-subscribe inside an effect so SSR / module-load doesn't
  // immediately fire a dispatch (preload may not be available yet).
  useEffect(() => {
    ensureSubscription();
  }, []);
  return {
    loading: data.loading,
    isLoadingMore: data.isLoadingMore,
    rows: data.rows,
    // Expose a paused cursor to automatic loading effects. A successful
    // Retry must re-arm them even if it returns the same head and count.
    hasMore: data.nextCursor !== null && data.error === null,
    appStats: data.appStats,
    totalLive: data.totalLive,
    kindStats: data.kindStats,
    trashTotal: data.trashTotal,
    error: data.error,
    loadMore,
    refresh: refetchHead
  };
}

/**
 * Re-export selection state. Phase 1.8 keeps selection in component
 * state, but expose this so future Phase 2 mode-router can lift it
 * up. (Not used yet.)
 */
export function useSelectedCaptureId(): [string | null, (id: string | null) => void] {
  const [selected, setSelected] = useState<string | null>(null);
  return [selected, setSelected];
}
