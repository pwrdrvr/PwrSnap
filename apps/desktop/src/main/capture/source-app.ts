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
import { rectIntersectsBounds } from "./rect-overlap";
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
 * Select the subset of PwrSnap's own on-screen windows from `snapshot`
 * that should be raised when a video or burst recording starts, in
 * front-to-back z-order.
 *
 * Why a `WindowInfo[]` selection instead of a bare boolean gate:
 *   - On macOS, `BrowserWindow.isVisible()` is `true` for windows on
 *     INACTIVE Spaces (e.g. Library + Burst Review sitting on Desktop 1
 *     while the user is on a 3-finger-swipe full-screen Space like
 *     Dormer). `snapshot` comes from `CGWindowListCopyWindowInfo`
 *     `.optionOnScreenOnly`, which lists ONLY windows on the active
 *     Space. Requiring every raised window to come from `snapshot`
 *     prevents activating or focusing an off-Space window and dragging
 *     macOS back to Desktop 1 when capture starts.
 *   - On the SAME Space, `snapshot` is in front-to-back z-order. If
 *     another app's window sits above ours and intersects `rect`, a
 *     free-region or whole-display selection must not yank PwrSnap on
 *     top of that app or steal its keyboard focus.
 *
 * Rules:
 *   - **Snapped to a window (`snappedWindowId !== undefined`)**:
 *     - Found in `snapshot` and owned by `ourPids` → `[snapped]`.
 *     - Found in `snapshot` and owned by another app → `[]`.
 *     - Absent from `snapshot` (vanished or empty snapshot) → `[]`.
 *   - **Free region / whole display (`snappedWindowId === undefined`)**:
 *     - Walk `snapshot` front-to-back across windows intersecting `rect`.
 *     - Collect our windows ahead of any other app's window intersecting
 *       `rect`, and stop at the first non-PwrSnap window intersecting
 *       `rect`. On a full-screen Space of another app or an empty Space,
 *       none of our windows appear in `snapshot`, so this returns `[]`.
 */
export function selectOurWindowsToRaise(
  rect: Rect,
  snappedWindowId: number | undefined,
  snapshot: readonly WindowInfo[],
  ourPids: ReadonlySet<number>
): WindowInfo[] {
  if (snappedWindowId !== undefined) {
    const snapped = findWindowById(snapshot, snappedWindowId);
    if (snapped === null || !ourPids.has(snapped.pid)) return [];
    return [snapped];
  }
  const eligible: WindowInfo[] = [];
  for (const win of snapshot) {
    if (!rectIntersectsBounds(rect, win.bounds)) continue;
    if (!ourPids.has(win.pid)) break;
    eligible.push(win);
  }
  return eligible;
}

/**
 * Pick the active-Space non-PwrSnap app PID to re-activate after the
 * selector hides for a video or burst recording when we are NOT raising
 * one of PwrSnap's own windows.
 *
 * Why this is needed even though the selector is an `NSPanel`:
 *   - Clicking the tray icon activates PwrSnap via `NSStatusItem` (and
 *     sets `previousAppPid = null`), while showing/focusing the selector
 *     resigns key status from the target window and lets PwrSnap's
 *     `focus-sink` absorb key when the selector hides. Full-screen apps
 *     like Dormer gate scrolling and input on `NSApp.isActive &&
 *     window.isKeyWindow`, so without returning activation the captured
 *     window ignores scrolling until clicked.
 *   - Both candidates are checked against `snapshot` (`CGWindowListCopyWindowInfo`
 *     `.optionOnScreenOnly`), so we ONLY ever activate an app that has a
 *     visible window on the CURRENT active Space — never an off-Space app.
 *
 * Priority:
 *   1. Explicitly snapped non-PwrSnap window in `snapshot`.
 *   2. For free-region / stale-snap selections:
 *      a. Center-hit window (`resolveSourceAppByRect`) when not ours.
 *      b. Topmost non-PwrSnap window intersecting `rect` in `snapshot` —
 *         handles partial-occlusion selections (e.g. Dormer covering the
 *         left side of `rect` ahead of PwrSnap's Library at center) even
 *         on tray-triggered captures where `previousAppPid === null`.
 *   3. `previousAppPid` when not ours and present in `snapshot` — handles
 *      selections over empty desktop beside an active-Space app, or when a
 *      snapped PwrSnap window vanished before commit.
 *   4. `null` otherwise (empty Space or no active-Space target app).
 */
export function resolveRecordingFocusReturnPid(
  rect: Rect,
  snappedWindowId: number | undefined,
  snapshot: readonly WindowInfo[],
  previousAppPid: number | null,
  ourPids: ReadonlySet<number>
): number | null {
  const snapped =
    snappedWindowId === undefined ? null : findWindowById(snapshot, snappedWindowId);
  if (snapped !== null && !ourPids.has(snapped.pid)) {
    return snapped.pid;
  }
  if (snapped === null) {
    const centerApp = resolveSourceAppByRect(rect, snapshot);
    if (centerApp !== null && !ourPids.has(centerApp.pid)) {
      return centerApp.pid;
    }
    const topmostIntersecting = snapshot.find(
      (w) => !ourPids.has(w.pid) && rectIntersectsBounds(rect, w.bounds)
    );
    if (topmostIntersecting !== undefined) {
      return topmostIntersecting.pid;
    }
  }
  if (
    previousAppPid !== null &&
    !ourPids.has(previousAppPid) &&
    snapshot.some((w) => w.pid === previousAppPid)
  ) {
    return previousAppPid;
  }
  return null;
}
