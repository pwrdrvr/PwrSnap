// Pure rules for the Burst Review window: which stills are chosen,
// subtractive culling with undo/redo, where the strip says "nothing changed
// here", and how times are written.
//
// Kept apart from the component so every selection and culling invariant can
// be checked against a model without rendering anything.

import type { BurstFrame } from "@pwrsnap/shared";

/** Indexes chosen to export or keep, as a sorted array (stable for React + equality). */
export type Selection = readonly number[];

/** One undoable delta applied to the culled set (in the forward direction). */
export type CullDelta = {
  /** Frames added to `culled` when moving forward (sorted). */
  readonly added: readonly number[];
  /** Frames removed from `culled` when moving forward (sorted). */
  readonly removed: readonly number[];
};

/** Undoable in-session culling state (frames hidden from the strip to narrow down). */
export type CullHistory = {
  readonly culled: readonly number[];
  readonly undoStack: readonly CullDelta[];
  readonly redoStack: readonly CullDelta[];
};

export const EMPTY_CULL_HISTORY: CullHistory = {
  culled: [],
  undoStack: [],
  redoStack: []
};

function normalize(indexes: Iterable<number>): Selection {
  return [...new Set(indexes)].sort((a, b) => a - b);
}

/** Visible stills in strip order: everything not culled. */
export function visibleFrames<T extends Pick<BurstFrame, "index">>(
  frames: readonly T[],
  culled: ReadonlySet<number>
): T[] {
  if (culled.size === 0) return [...frames];
  return frames.filter((f) => !culled.has(f.index));
}

/** Flip one still. Stills already kept as snaps cannot be chosen again. */
export function toggleFrame(selection: Selection, index: number, kept: ReadonlySet<number>): Selection {
  if (kept.has(index)) return selection;
  return selection.includes(index)
    ? selection.filter((i) => i !== index)
    : normalize([...selection, index]);
}

/**
 * ⇧-click / ⇧-arrow: choose every still from `anchor` to `to` inclusive (in
 * strip order, either direction), on top of what is already chosen. Kept
 * stills inside the range are skipped. An anchor that is not in the strip
 * (the strip changed under it) chooses just `to`.
 */
export function selectRange(
  selection: Selection,
  frames: readonly Pick<BurstFrame, "index">[],
  anchor: number,
  to: number,
  kept: ReadonlySet<number>
): Selection {
  const a = frames.findIndex((f) => f.index === anchor);
  const b = frames.findIndex((f) => f.index === to);
  if (b < 0) return selection;
  const [lo, hi] = a < 0 ? [b, b] : a <= b ? [a, b] : [b, a];
  const add = frames.slice(lo, hi + 1).map((f) => f.index).filter((i) => !kept.has(i));
  return normalize([...selection, ...add]);
}

/** `A`: choose every keepable still, or clear when all of them already are. */
export function toggleAll(
  selection: Selection,
  frames: readonly Pick<BurstFrame, "index">[],
  kept: ReadonlySet<number>
): Selection {
  const keepable = frames.map((f) => f.index).filter((i) => !kept.has(i));
  const selected = new Set(selection);
  const all = keepable.every((i) => selected.has(i));
  return all ? [] : normalize(keepable);
}

/** Drop chosen indexes that are no longer keepable (kept, culled, or gone). */
export function reconcileSelection(
  selection: Selection,
  frames: readonly Pick<BurstFrame, "index">[],
  kept: ReadonlySet<number>
): Selection {
  const present = new Set(frames.map((f) => f.index));
  const next = selection.filter((i) => present.has(i) && !kept.has(i));
  return next.length === selection.length ? selection : next;
}

/**
 * Which visible stills Delete / Backspace should cull:
 *  - when any stills are chosen, cull every chosen visible (unkept) still;
 *  - otherwise cull the still currently on the stage (when unkept).
 */
export function cullTargets(
  selection: Selection,
  focusIndex: number | null,
  visible: readonly Pick<BurstFrame, "index">[],
  kept: ReadonlySet<number>
): number[] {
  const present = new Set(visible.map((f) => f.index));
  if (selection.length > 0) {
    return selection.filter((i) => present.has(i) && !kept.has(i));
  }
  if (focusIndex !== null && present.has(focusIndex) && !kept.has(focusIndex)) {
    return [focusIndex];
  }
  return [];
}

/**
 * Which still takes the stage right after `removing` leaves `visible`:
 *  - if the current stage still survived, keep it;
 *  - otherwise take the nearest surviving still ahead of it;
 *  - if nothing survives ahead, take the nearest surviving still behind it;
 *  - null if every still was removed.
 */
export function nextFocusAfterCull(
  visible: readonly Pick<BurstFrame, "index">[],
  focusIndex: number | null,
  removing: ReadonlySet<number>
): number | null {
  if (removing.size === 0) return focusIndex;
  if (focusIndex !== null && !removing.has(focusIndex) && visible.some((f) => f.index === focusIndex)) {
    return focusIndex;
  }
  let pos = focusIndex === null ? -1 : visible.findIndex((f) => f.index === focusIndex);
  if (pos < 0) pos = visible.findIndex((f) => removing.has(f.index));
  if (pos < 0) return visible.find((f) => !removing.has(f.index))?.index ?? null;
  for (let i = pos + 1; i < visible.length; i++) {
    const idx = visible[i]!.index;
    if (!removing.has(idx)) return idx;
  }
  for (let i = pos - 1; i >= 0; i--) {
    const idx = visible[i]!.index;
    if (!removing.has(idx)) return idx;
  }
  return null;
}

/** Record a batch cull onto the undo stack; clears redo. No-op if nothing new. */
export function applyCull(history: CullHistory, removing: readonly number[]): CullHistory {
  const existing = new Set(history.culled);
  const added = normalize(removing.filter((i) => !existing.has(i)));
  if (added.length === 0) return history;
  return {
    culled: normalize([...history.culled, ...added]),
    undoStack: [...history.undoStack, { added, removed: [] }],
    redoStack: []
  };
}

export type CullStepDiff = {
  readonly history: CullHistory;
  /** Frames that became visible in this step (sorted). */
  readonly restored: readonly number[];
  /** Frames that became culled in this step (sorted). */
  readonly removed: readonly number[];
};

/** Undo the last cull/restore step, returning both restored and re-culled diffs. */
export function undoCull(history: CullHistory): CullStepDiff {
  if (history.undoStack.length === 0) return { history, restored: [], removed: [] };
  const delta = history.undoStack.at(-1)!;
  const restored = delta.added;
  const removed = delta.removed;
  const restoredSet = new Set(restored);
  const nextCulled =
    removed.length === 0
      ? history.culled.filter((i) => !restoredSet.has(i))
      : normalize([...history.culled.filter((i) => !restoredSet.has(i)), ...removed]);
  return {
    history: {
      culled: nextCulled,
      undoStack: history.undoStack.slice(0, -1),
      redoStack: [...history.redoStack, delta]
    },
    restored,
    removed
  };
}

/** Redo an undone cull/restore step, returning both restored and re-culled diffs. */
export function redoCull(history: CullHistory): CullStepDiff {
  if (history.redoStack.length === 0) return { history, restored: [], removed: [] };
  const delta = history.redoStack.at(-1)!;
  const removed = delta.added;
  const restored = delta.removed;
  const restoredSet = new Set(restored);
  const nextCulled =
    removed.length === 0
      ? history.culled.filter((i) => !restoredSet.has(i))
      : normalize([...history.culled.filter((i) => !restoredSet.has(i)), ...removed]);
  return {
    history: {
      culled: nextCulled,
      undoStack: [...history.undoStack, delta],
      redoStack: history.redoStack.slice(0, -1)
    },
    restored,
    removed
  };
}

/** Restore every culled still as one undoable step. */
export function restoreAllCulled(history: CullHistory): CullStepDiff {
  if (history.culled.length === 0) return { history, restored: [], removed: [] };
  const restored = history.culled;
  return {
    history: {
      culled: [],
      undoStack: [...history.undoStack, { added: [], removed: restored }],
      redoStack: []
    },
    restored,
    removed: []
  };
}

/**
 * Reconcile selection and stage focus after an undo/redo/restore step.
 * Guarantees two invariants in both directions (whether the step restored
 * frames or re-culled frames, e.g. undoing "Restore all"):
 *  - `selection` never retains a newly re-culled frame;
 *  - `focusIndex` always lands on a visible frame whenever any frame is
 *    visible, and is `null` iff no visible frames remain.
 */
export function applyCullStepToView(args: {
  readonly currentVisible: readonly Pick<BurstFrame, "index">[];
  readonly nextVisible: readonly Pick<BurstFrame, "index">[];
  readonly selection: Selection;
  readonly focusIndex: number | null;
  readonly restored: readonly number[];
  readonly removed: readonly number[];
  readonly selectRestoredBatch: boolean;
}): {
  readonly selection: Selection;
  readonly focusIndex: number | null;
  readonly anchor: number | null;
} {
  const { currentVisible, nextVisible, selection, focusIndex, restored, removed, selectRestoredBatch } = args;
  const removedSet = new Set(removed);
  let nextSelection = removedSet.size > 0 ? selection.filter((i) => !removedSet.has(i)) : selection;
  let nextFocus = focusIndex;

  if (removedSet.size > 0) {
    nextFocus = nextFocusAfterCull(currentVisible, nextFocus, removedSet);
  }
  if (restored.length > 0) {
    nextFocus = restored[0]!;
    if (selectRestoredBatch && restored.length > 1 && removed.length === 0) {
      nextSelection = restored;
    }
  }
  // Final safety clamp against nextVisible in case focus was null or drifted.
  const nextVisibleSet = new Set(nextVisible.map((f) => f.index));
  nextSelection = nextSelection.filter((i) => nextVisibleSet.has(i));
  if (nextFocus === null || !nextVisibleSet.has(nextFocus)) {
    nextFocus = nextVisible[0]?.index ?? null;
  }
  return {
    selection: nextSelection,
    focusIndex: nextFocus,
    anchor: nextFocus
  };
}

/** Drop culled indexes that are gone or already kept (e.g. after a partial keep),
 *  and prune any stack deltas that become no-ops so Undo/Redo never stall. */
export function reconcileCullHistory(
  history: CullHistory,
  frames: readonly Pick<BurstFrame, "index">[],
  kept: ReadonlySet<number>
): CullHistory {
  const present = new Set(frames.map((f) => f.index));
  const keepList = (list: readonly number[]): readonly number[] =>
    list.filter((i) => present.has(i) && !kept.has(i));

  let changed = false;
  const nextCulled = keepList(history.culled);
  if (nextCulled.length !== history.culled.length) changed = true;

  const filterStack = (stack: readonly CullDelta[]): readonly CullDelta[] => {
    const out: CullDelta[] = [];
    for (const delta of stack) {
      const added = keepList(delta.added);
      const removed = keepList(delta.removed);
      if (added.length !== delta.added.length || removed.length !== delta.removed.length) {
        changed = true;
      }
      if (added.length === 0 && removed.length === 0) {
        changed = true;
        continue;
      }
      out.push(
        added.length === delta.added.length && removed.length === delta.removed.length
          ? delta
          : { added, removed }
      );
    }
    return out;
  };

  const nextUndo = filterStack(history.undoStack);
  const nextRedo = filterStack(history.redoStack);
  if (!changed) return history;
  return {
    culled: nextCulled,
    undoStack: nextUndo,
    redoStack: nextRedo
  };
}

/**
 * The recorder only writes a still when the screen changed, so a long
 * spacing between neighbours means "nothing moved for this long". The
 * strip marks a spacing past 1.5 frame intervals; the value is the time
 * the screen sat still.
 */
export function stillGaps(
  frames: readonly Pick<BurstFrame, "index" | "offsetMs">[],
  fps: number
): Map<number, number> {
  const interval = 1000 / fps;
  const gaps = new Map<number, number>();
  for (let i = 0; i + 1 < frames.length; i++) {
    const gap = frames[i + 1]!.offsetMs - frames[i]!.offsetMs;
    if (gap > interval * 1.5) gaps.set(frames[i]!.index, gap);
  }
  return gaps;
}

/**
 * Where the strip scrolls so the still on the stage sits in its middle.
 * All four numbers are layout measures in the strip's scroll coordinates
 * (offsetLeft / offsetWidth of the thumb, clientWidth / scrollWidth of the
 * strip). The result is clamped to the strip's scroll range, so the first
 * and last stills sit at the ends instead of pulling empty space in.
 */
export function centeredScrollLeft(
  itemLeft: number,
  itemWidth: number,
  viewportWidth: number,
  contentWidth: number
): number {
  const max = Math.max(0, contentWidth - viewportWidth);
  const want = itemLeft + itemWidth / 2 - viewportWidth / 2;
  return Math.min(max, Math.max(0, want));
}

/**
 * The least scroll that shows the whole still (plus `margin` either side),
 * for a still the user just clicked: the strip must not slide out from
 * under the pointer, so a still already in view leaves it where it is.
 * Same coordinates as `centeredScrollLeft`, plus the strip's scrollLeft now.
 */
export function revealScrollLeft(
  itemLeft: number,
  itemWidth: number,
  scrollLeft: number,
  viewportWidth: number,
  contentWidth: number,
  margin = 0
): number {
  const max = Math.max(0, contentWidth - viewportWidth);
  let next = scrollLeft;
  if (itemLeft - margin < next) next = itemLeft - margin;
  else if (itemLeft + itemWidth + margin > next + viewportWidth) next = itemLeft + itemWidth + margin - viewportWidth;
  return Math.min(max, Math.max(0, next));
}

/** `12:03:04.512` in the viewer's local time. */
export function formatClock(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "--:--:--.---";
  const pad = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** `+1.300 s` — always three decimals, so columns line up. Same words as
 *  main's label (offsets here are never negative: they count from a still
 *  at or before this one). */
export function formatOffset(ms: number): string {
  return `+${(Math.max(0, Math.round(ms)) / 1000).toFixed(3)} s`;
}

/** `0.8 s` for a still-gap marker. */
export function formatGap(ms: number): string {
  return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

/**
 * The label a kept snap will carry: its own clock time and its offset from
 * the FIRST KEPT still (not the first in the ring), so a reader of the kept
 * set sees the spacing between exactly the frames they were sent. Mirrors
 * main's `captureTimeLabel`.
 */
export function stampPreview(
  frame: Pick<BurstFrame, "capturedAt" | "offsetMs">,
  firstKeptOffsetMs: number
): string {
  return `${formatClock(frame.capturedAt)} (${formatOffset(frame.offsetMs - firstKeptOffsetMs)})`;
}
