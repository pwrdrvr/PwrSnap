// Shared source-app resolution helpers. The image capture handler and
// the interactive recording entry point both attribute a capture/
// recording to whatever app owns the window the user pointed at; this
// module is their single source of truth so the two paths can't drift
// (image → "Claude", video → "Unknown App" was the symptom of an
// earlier drift).
//
// Also home to the pure decision helper that the video-recording entry
// uses to gate "raise our window vs. yield focus to the previous app"
// — same input shape (selection + snapshot + our pids), kept here
// alongside the resolver so both decisions stay aligned.

import type { Rect } from "@pwrsnap/shared";
import { findWindowAt, type WindowInfo } from "./window-list";

// A Separate capture looks up many picks in the same two stacks. Keep
// the original z-order for rect fallback and the first match for each id.
type WindowSnapshot = readonly WindowInfo[] | ReturnType<typeof indexWindowSnapshot>;

export function indexWindowSnapshot(windows: readonly WindowInfo[]) {
  const byId = new Map<number, WindowInfo>();
  for (const window of windows) {
    const id = window.windowId;
    if (!byId.has(id)) byId.set(id, window);
  }
  return { windows, byId };
}

/**
 * Resolve the source app by hit-testing the rect's center against the
 * window-list snapshot. Returns the topmost window under the center
 * point, or null if no window covers it.
 */
export function resolveSourceAppByRect(
  rect: Rect,
  windows: readonly WindowInfo[]
): WindowInfo | null {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  return findWindowAt(windows, cx, cy);
}

/**
 * Find a window in the snapshot by its CGWindowList id. Used after a
 * snap-to-window commit to recover full app metadata (bundle id, app
 * name) for the source.
 */
export function findWindowById(
  windows: WindowSnapshot,
  windowId: number
): WindowInfo | null {
  if ("byId" in windows) return windows.byId.get(windowId) ?? null;
  return windows.find((w) => w.windowId === windowId) ?? null;
}

/**
 * Three-tier resolution for the source-app of a selector commit:
 *
 *   1. If the user snapped to a window, look it up by id.
 *   2. If that fails (the window closed between selection + capture,
 *      moved to another display, etc.), fall back to a rect-center hit
 *      test against the same snapshot.
 *   3. If the user drew a free region (no snap), only the hit test.
 *
 * Shared by `capture:interactive` and the video-recording entry point
 * so the same selection attributes the same source app regardless of
 * which one the user kicked off.
 */
export function resolveSelectionSourceApp(
  rect: Rect,
  snappedWindowId: number | undefined,
  windows: WindowSnapshot
): WindowInfo | null {
  const snapped = snappedWindowId === undefined ? null : findWindowById(windows, snappedWindowId);
  return snapped ?? resolveSourceAppByRect(rect, "byId" in windows ? windows.windows : windows);
}

/**
 * Resolve the title for the exact window the selector snapped to.
 *
 * Title attribution is intentionally stricter than source-app attribution:
 * app identity can safely fall back to the window under the selected rect,
 * while a title from that fallback could describe a completely different
 * document. The selector snapshot proves which process owned the selected
 * native window id; a fresh list proves that the same id + pid still exists.
 * Native window ids can be reused (especially HWNDs on Windows), so an id
 * whose pid changed is treated as a miss rather than inheriting the new
 * window's title.
 *
 * The live title wins when it changed between snapshots. Missing/empty titles
 * are returned as-is and normalized at the persistence boundary.
 */
export function resolveSelectedWindowTitle(
  snappedWindowId: number | undefined,
  selectionSnapshot: WindowSnapshot,
  liveWindows: WindowSnapshot
): string | null {
  if (snappedWindowId === undefined) return null;
  const selected = findWindowById(selectionSnapshot, snappedWindowId);
  if (selected === null) return null;
  const live = findWindowById(liveWindows, snappedWindowId);
  if (live === null || live.pid !== selected.pid) return null;
  return live.title;
}

/**
 * Decide whether the video-recording flow should consider raising our
 * own windows after the user commits a selection. The actual raise
 * looks up live `BrowserWindow` instances by intersecting the rect
 * with their bounds — this helper just gates whether that step should
 * run at all.
 *
 * Rules:
 *   - User snapped to one of OUR windows → consider raising. The user
 *     explicitly pointed at PwrSnap; we want it on top.
 *   - User snapped to ANOTHER app's window → leave focus alone. They
 *     picked Claude / Finder / etc.; raising the Library would obscure
 *     the very window they wanted to record (e.g. when the Library is
 *     sitting partially behind Claude on screen).
 *   - No snap (free-region drag) → consider raising. If the rect
 *     happens to overlap our window, the user clearly meant to include
 *     it in the recording, so it should be visible during capture.
 *
 * `ourPids` is the result of `selfPidSet()`. Pid-matching for the
 * snapped window is sufficient for the user-facing snap target case
 * (Library / Settings / Sizzle / edit). DevTools windows share our
 * pid but the user explicitly opened them and is unlikely to mind
 * either branch's behavior — pragmatic over perfect.
 */
export function shouldConsiderRaisingOurWindows(
  snappedWindowId: number | undefined,
  snapshot: readonly WindowInfo[],
  ourPids: ReadonlySet<number>
): boolean {
  if (snappedWindowId === undefined) return true;
  const snapped = findWindowById(snapshot, snappedWindowId);
  if (snapped === null) return true; // unknown snap target → fall back to overlap check
  return ourPids.has(snapped.pid);
}
