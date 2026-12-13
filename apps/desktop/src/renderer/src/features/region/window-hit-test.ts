import type { WindowSnapEntry } from "../../preload-types";

// A frame owns its left/top pixel. The next tiled window owns the first
// pixel beyond its width or height.
export function containsWindowPoint(entry: WindowSnapEntry, x: number, y: number): boolean {
  const r = entry.rawRect;
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

// Scoped to one immutable front-to-back list. Keep only the most recent
// hover area and Tab stack, regardless of how long the picker stays open.
export function windowHitTest(windows: readonly WindowSnapEntry[]) {
  let left = 0, right = 0, top = 0, bottom = 0;
  let front: WindowSnapEntry | null = null;
  let tabs: { x: number; y: number; hits: WindowSnapEntry[]; index: Map<number, number> } | undefined;

  return {
    at(x: number, y: number) {
      if (x >= left && x < right && y >= top && y < bottom) return front;
      // Each miss contributes one separating edge. Stay on this side of
      // all those edges and inside the first hit and it must still win.
      left = top = -Infinity;
      right = bottom = Infinity;
      front = null;
      for (const entry of windows) {
        const r = entry.rawRect;
        if (x < r.x) right = Math.min(right, r.x);
        else if (x >= r.x + r.w) left = Math.max(left, r.x + r.w);
        else if (y < r.y) bottom = Math.min(bottom, r.y);
        else if (y >= r.y + r.h) top = Math.max(top, r.y + r.h);
        else {
          left = Math.max(left, r.x);
          right = Math.min(right, r.x + r.w);
          top = Math.max(top, r.y);
          bottom = Math.min(bottom, r.y + r.h);
          front = entry;
          break;
        }
      }
      return front;
    },
    cycle(x: number, y: number, current: WindowSnapEntry | null, reverse: boolean) {
      if (!tabs || x !== tabs.x || y !== tabs.y) {
        const hits = windows.filter(entry => containsWindowPoint(entry, x, y));
        tabs = { x, y, hits, index: new Map(hits.map((entry, i) => [entry.windowId, i])) };
      }
      const { hits, index } = tabs;
      if (!hits.length) return null;
      const i = current && index.get(current.windowId);
      if (i == null) return hits[reverse ? hits.length - 1 : 0]!;
      return hits[(i + (reverse ? -1 : 1) + hits.length) % hits.length]!;
    }
  };
}
