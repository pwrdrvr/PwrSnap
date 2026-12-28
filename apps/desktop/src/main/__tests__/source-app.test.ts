// Unit tests for the shared source-app resolution helpers. Image
// capture and interactive video recording both call
// `resolveSelectionSourceApp` so the same selection attributes the
// same source app regardless of which entry point kicked it off. The
// pre-fix video path only looked up the app when the user held ⇧
// (fullWindow), so a plain click on Claude attributed "Unknown App".

import { describe, expect, test } from "vitest";
import fc from "fast-check";
import type { WindowInfo } from "../capture/window-list";
import { rectIntersectsBounds } from "../capture/rect-overlap";
import {
  findWindowById,
  resolveRecordingFocusReturnPid,
  resolveSelectedWindowTitle,
  resolveSelectionSourceApp,
  resolveSourceAppByRect,
  selectOurWindowsToRaise
} from "../capture/source-app";

function win(
  overrides: {
    windowId?: number;
    pid?: number;
    bundleId?: string | null;
    appName?: string | null;
    title?: string | null;
    bounds?: { x: number; y: number; width: number; height: number };
  } = {}
): WindowInfo {
  return {
    windowId: overrides.windowId ?? 100,
    pid: overrides.pid ?? 1234,
    bundleId: overrides.bundleId ?? null,
    appName: overrides.appName ?? null,
    title: overrides.title ?? null,
    bounds: overrides.bounds ?? { x: 0, y: 0, width: 800, height: 600 },
    layer: 0,
    alpha: 1,
    isFrontmostInApp: true
  };
}

describe("findWindowById", () => {
  test("returns the window with a matching id", () => {
    const claude = win({ windowId: 42, appName: "Claude" });
    const finder = win({ windowId: 99, appName: "Finder" });
    expect(findWindowById([claude, finder], 42)).toBe(claude);
  });

  test("returns null when no id matches", () => {
    expect(findWindowById([win({ windowId: 1 })], 999)).toBeNull();
  });

  test("returns null on an empty snapshot", () => {
    expect(findWindowById([], 1)).toBeNull();
  });
});

describe("resolveSourceAppByRect", () => {
  test("hit-tests the rect center against the snapshot", () => {
    // Claude covers the left half, Finder covers the right half. A
    // rect centered on the left half resolves to Claude.
    const claude = win({
      appName: "Claude",
      bounds: { x: 0, y: 0, width: 500, height: 1000 }
    });
    const finder = win({
      appName: "Finder",
      bounds: { x: 500, y: 0, width: 500, height: 1000 }
    });
    const rect = { x: 100, y: 100, w: 200, h: 200 }; // center = (200, 200)
    expect(resolveSourceAppByRect(rect, [claude, finder])).toBe(claude);
  });

  test("returns null when no window covers the rect center", () => {
    const claude = win({
      appName: "Claude",
      bounds: { x: 0, y: 0, width: 100, height: 100 }
    });
    const rect = { x: 500, y: 500, w: 100, h: 100 }; // center outside claude
    expect(resolveSourceAppByRect(rect, [claude])).toBeNull();
  });
});

describe("resolveSelectionSourceApp", () => {
  const claude = win({
    windowId: 42,
    appName: "Claude",
    bundleId: "com.anthropic.claudefordesktop",
    bounds: { x: 0, y: 0, width: 500, height: 1000 }
  });
  const finder = win({
    windowId: 99,
    appName: "Finder",
    bundleId: "com.apple.finder",
    bounds: { x: 500, y: 0, width: 500, height: 1000 }
  });
  const snapshot = [claude, finder];

  test("snap by window id wins when the window is still in the snapshot", () => {
    // The user snapped to Claude (windowId 42) but the rect happens to
    // be centered on Finder's half. The snap id is the user's intent,
    // so we honor it over the hit-test.
    const rect = { x: 700, y: 100, w: 100, h: 100 }; // centered on Finder
    expect(resolveSelectionSourceApp(rect, 42, snapshot)).toBe(claude);
  });

  test("falls back to rect-center hit test when snapped window vanished", () => {
    // User snapped to a window that closed between selection + commit
    // (snappedWindowId no longer in snapshot). Hit-test the rect
    // center as a best-effort fallback.
    const rect = { x: 100, y: 100, w: 100, h: 100 }; // centered on Claude
    expect(resolveSelectionSourceApp(rect, 12345, snapshot)).toBe(claude);
  });

  test("uses only the rect hit test when no snap was made (free region)", () => {
    const rect = { x: 600, y: 100, w: 100, h: 100 }; // centered on Finder
    expect(resolveSelectionSourceApp(rect, undefined, snapshot)).toBe(finder);
  });

  test("returns null when neither lookup resolves", () => {
    const rect = { x: 10_000, y: 10_000, w: 50, h: 50 }; // outside everything
    expect(resolveSelectionSourceApp(rect, undefined, snapshot)).toBeNull();
    expect(resolveSelectionSourceApp(rect, 12345, snapshot)).toBeNull();
  });

  test("returns null on an empty snapshot regardless of snap id", () => {
    const rect = { x: 100, y: 100, w: 100, h: 100 };
    expect(resolveSelectionSourceApp(rect, undefined, [])).toBeNull();
    expect(resolveSelectionSourceApp(rect, 42, [])).toBeNull();
  });
});

describe("resolveSelectedWindowTitle", () => {
  const selected = win({
    windowId: 42,
    pid: 7001,
    title: "Roadmap — 東京 🚀"
  });

  test("uses the live Unicode title for the exact selected id and pid", () => {
    const live = win({
      windowId: 42,
      pid: 7001,
      title: "Roadmap — 東京 🚀 (edited)"
    });
    expect(resolveSelectedWindowTitle(42, [selected], [live])).toBe(
      "Roadmap — 東京 🚀 (edited)"
    );
  });

  test("returns null for a free region", () => {
    expect(resolveSelectedWindowTitle(undefined, [selected], [selected])).toBeNull();
  });

  test("returns null when the selected id is absent from the original snapshot", () => {
    expect(resolveSelectedWindowTitle(42, [], [selected])).toBeNull();
  });

  test("returns null when the selected window disappeared", () => {
    const replacementUnderTheSameRect = win({
      windowId: 99,
      pid: 8002,
      title: "Unrelated replacement",
      bounds: selected.bounds
    });
    expect(
      resolveSelectedWindowTitle(42, [selected], [replacementUnderTheSameRect])
    ).toBeNull();
  });

  test("returns null when a native id was reused by another process", () => {
    const reused = win({
      windowId: 42,
      pid: 8002,
      title: "Different process"
    });
    expect(resolveSelectedWindowTitle(42, [selected], [reused])).toBeNull();
  });

  test("preserves an empty live title for persistence normalization", () => {
    const live = win({ windowId: 42, pid: 7001, title: "" });
    expect(resolveSelectedWindowTitle(42, [selected], [live])).toBe("");
  });
});

describe("selectOurWindowsToRaise", () => {
  // PwrSnap = pid 1234; Claude/Dormer = pid 5678.
  const OUR_PID = 1234;
  const OTHER_PID = 5678;
  const ourPids = new Set<number>([OUR_PID]);
  const FULL_RECT = { x: 0, y: 0, w: 800, h: 600 };

  const ourLibrary = win({
    windowId: 10,
    pid: OUR_PID,
    appName: "PwrSnap",
    bundleId: "com.pwrdrvr.pwrsnap",
    bounds: { x: 0, y: 0, width: 800, height: 600 }
  });
  const ourReview = win({
    windowId: 11,
    pid: OUR_PID,
    appName: "PwrSnap",
    bundleId: "com.pwrdrvr.pwrsnap",
    bounds: { x: 40, y: 40, width: 700, height: 500 }
  });
  const otherWindow = win({
    windowId: 20,
    pid: OTHER_PID,
    appName: "Dormer",
    bundleId: "com.pwrdrvr.dormer",
    bounds: { x: 0, y: 0, width: 800, height: 600 }
  });

  test("free-region drag when our window is frontmost → returns our window", () => {
    expect(selectOurWindowsToRaise(FULL_RECT, undefined, [ourLibrary, otherWindow], ourPids)).toEqual([
      ourLibrary
    ]);
  });

  test("free-region drag when another app sits above our window in rect → returns empty", () => {
    // Another app covers the selection on the same Space: raising our
    // Library would yank it on top of what the user is trying to capture.
    expect(selectOurWindowsToRaise(FULL_RECT, undefined, [otherWindow, ourLibrary], ourPids)).toEqual([]);
  });

  test("free-region drag on a full-screen Space (no PwrSnap window in snapshot) → returns empty", () => {
    expect(selectOurWindowsToRaise(FULL_RECT, undefined, [otherWindow], ourPids)).toEqual([]);
  });

  test("free-region drag over our window on Display 2 ignores elevated fullscreen app on Display 1", () => {
    const dormerDisplay1 = win({
      windowId: 20,
      pid: OTHER_PID,
      appName: "Dormer",
      bounds: { x: 0, y: 0, width: 1512, height: 982 }
    });
    const libraryDisplay2 = win({
      windowId: 10,
      pid: OUR_PID,
      appName: "PwrSnap",
      bounds: { x: 1600, y: 100, width: 1200, height: 800 }
    });
    expect(
      selectOurWindowsToRaise(
        { x: 1700, y: 200, w: 600, h: 400 },
        undefined,
        [dormerDisplay1, libraryDisplay2],
        ourPids
      )
    ).toEqual([libraryDisplay2]);
  });

  test("snapped to one of our windows → returns ONLY that snapped window", () => {
    expect(
      selectOurWindowsToRaise(FULL_RECT, ourReview.windowId, [otherWindow, ourReview, ourLibrary], ourPids)
    ).toEqual([ourReview]);
  });

  test("snapped to another app's window → returns empty", () => {
    expect(
      selectOurWindowsToRaise(FULL_RECT, otherWindow.windowId, [otherWindow, ourLibrary], ourPids)
    ).toEqual([]);
  });

  test("snap id not found in snapshot or empty snapshot → returns empty (never guess across Spaces)", () => {
    expect(selectOurWindowsToRaise(FULL_RECT, 999, [otherWindow, ourLibrary], ourPids)).toEqual([]);
    expect(selectOurWindowsToRaise(FULL_RECT, 20, [], ourPids)).toEqual([]);
    expect(selectOurWindowsToRaise(FULL_RECT, undefined, [], ourPids)).toEqual([]);
  });

  test("multiple our-pids — any match treats the snap target as ours", () => {
    const multiPid = new Set<number>([OUR_PID, 9999]);
    const ourSecondPid = win({
      windowId: 30,
      pid: 9999,
      appName: "PwrSnap (renderer)"
    });
    expect(
      selectOurWindowsToRaise(FULL_RECT, 30, [ourSecondPid, otherWindow, ourLibrary], multiPid)
    ).toEqual([ourSecondPid]);
  });

  test("property: free-region selection only raises our on-screen windows ahead of any other app intersecting rect", () => {
    const boxArb = fc.record({
      x: fc.integer({ min: 0, max: 500 }),
      y: fc.integer({ min: 0, max: 500 }),
      width: fc.integer({ min: 20, max: 400 }),
      height: fc.integer({ min: 20, max: 400 })
    });
    const winArb = fc
      .record({
        windowId: fc.integer({ min: 1, max: 10_000 }),
        ours: fc.boolean(),
        bounds: boxArb
      })
      .map((item) =>
        win({
          windowId: item.windowId,
          pid: item.ours ? OUR_PID : OTHER_PID,
          bounds: item.bounds
        })
      );
    const rectArb = fc.record({
      x: fc.integer({ min: 0, max: 500 }),
      y: fc.integer({ min: 0, max: 500 }),
      w: fc.integer({ min: 20, max: 400 }),
      h: fc.integer({ min: 20, max: 400 })
    });

    fc.assert(
      fc.property(rectArb, fc.array(winArb, { maxLength: 12 }), (rect, snapshot) => {
        const chosen = selectOurWindowsToRaise(rect, undefined, snapshot, ourPids);
        // Every chosen window must be ours, present in snapshot, intersecting rect,
        // and strictly ahead of the first non-ours window intersecting rect.
        const firstOtherIdx = snapshot.findIndex(
          (w) => !ourPids.has(w.pid) && rectIntersectsBounds(rect, w.bounds)
        );
        const expected = snapshot.filter(
          (w, idx) =>
            ourPids.has(w.pid) &&
            rectIntersectsBounds(rect, w.bounds) &&
            (firstOtherIdx === -1 || idx < firstOtherIdx)
        );
        expect(chosen).toEqual(expected);
      }),
      { numRuns: 100 }
    );
  });
});

describe("resolveRecordingFocusReturnPid", () => {
  const OUR_PID = 1234;
  const DORMER_PID = 5678;
  const TERMINAL_PID = 9012;
  const ourPids = new Set<number>([OUR_PID]);
  const FULL_RECT = { x: 0, y: 0, w: 800, h: 600 };

  const dormer = win({
    windowId: 20,
    pid: DORMER_PID,
    appName: "Dormer",
    bounds: { x: 0, y: 0, width: 800, height: 600 }
  });
  const terminal = win({
    windowId: 30,
    pid: TERMINAL_PID,
    appName: "Terminal",
    bounds: { x: 900, y: 0, width: 600, height: 600 }
  });
  const library = win({
    windowId: 10,
    pid: OUR_PID,
    appName: "PwrSnap",
    bounds: { x: 0, y: 0, width: 800, height: 600 }
  });

  test("returns target app PID even when previousAppPid is null (tray-triggered capture)", () => {
    expect(
      resolveRecordingFocusReturnPid(FULL_RECT, undefined, [dormer], null, ourPids)
    ).toBe(DORMER_PID);
  });

  test("prefers selected target app over a previousAppPid on another window/display", () => {
    expect(
      resolveRecordingFocusReturnPid(FULL_RECT, undefined, [dormer, terminal], TERMINAL_PID, ourPids)
    ).toBe(DORMER_PID);
  });

  test("falls back to previousAppPid when selection is over empty desktop beside an active-Space app", () => {
    expect(
      resolveRecordingFocusReturnPid(
        { x: 1600, y: 0, w: 200, h: 200 },
        undefined,
        [terminal],
        TERMINAL_PID,
        ourPids
      )
    ).toBe(TERMINAL_PID);
  });

  test("never returns an off-Space previousAppPid absent from snapshot", () => {
    expect(
      resolveRecordingFocusReturnPid(FULL_RECT, undefined, [], DORMER_PID, ourPids)
    ).toBeNull();
  });

  test("never returns our own PID", () => {
    expect(
      resolveRecordingFocusReturnPid(FULL_RECT, undefined, [library], OUR_PID, ourPids)
    ).toBeNull();
  });
});
