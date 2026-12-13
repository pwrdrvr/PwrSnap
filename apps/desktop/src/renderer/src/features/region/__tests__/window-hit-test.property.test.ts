import { expect, test } from "vitest";
import fc from "fast-check";
import type { WindowSnapEntry } from "../../../preload-types";
import { windowHitTest } from "../window-hit-test";

const coord = fc.integer({ min: -5, max: 10 });
const span = fc.integer({ min: 1, max: 12 });
const frame = fc.record({ x: coord, y: coord, w: span, h: span });
function entry(rawRect: WindowSnapEntry["rawRect"], windowId: number): WindowSnapEntry {
  return { rawRect, rect: rawRect, windowId, pid: 1, zIndex: windowId,
    title: null, bundleId: null, appName: null, ownedByUs: false };
}

test("hover and forward/backward Tab agree with the front-to-back stack of pixels", () => {
  fc.assert(fc.property(fc.array(frame, { minLength: 1, maxLength: 30 }),
    fc.array(fc.record({ x: coord, y: coord, reverse: fc.boolean(), steps: fc.nat(4) }),
      { minLength: 3, maxLength: 30 }), (frames, moves) => {
      const windows = frames.map(entry);
      const hit = windowHitTest(windows);
      for (const { x, y, reverse, steps } of moves) {
        const under = windows.filter(({ rawRect: r }) =>
          x - r.x >= 0 && x - r.x < r.w && y - r.y >= 0 && y - r.y < r.h);
        let target = hit.at(x, y);
        expect(target).toBe(under[0] ?? null);
        for (let i = 0; i < steps; i++) {
          target = hit.cycle(x, y, target, reverse);
          if (reverse) under.unshift(...under.splice(-1));
          else under.push(...under.splice(0, 1));
          expect(target).toBe(under[0] ?? null);
        }
      }
    }));
});

test.each([128, 256, 512])("one stack pass per stable desktop hover or Tab cycle at %i windows", n => {
  let reads = 0;
  const stack = Array.from({ length: n }, (_, i) => {
    const item = entry({ x: 100, y: 100, w: 400, h: 300 }, i);
    return { ...item, get rawRect() { reads++; return item.rawRect; } };
  });
  const hit = windowHitTest(stack);
  for (let i = 0; i < n; i++) expect(hit.at(10 + i % 60, 200)).toBeNull();
  const hoverReads = reads;
  let target = stack[0]!;
  for (let i = 0; i < n; i++) {
    target = hit.cycle(110, 110, target, false)!;
    expect(target).toBe(stack[(i + 1) % n]);
  }
  expect({ hoverReads, tabReads: reads - hoverReads }).toEqual({ hoverReads: n, tabReads: n });
});

test("the first row below a two-row window is outside it", () => {
  const item = entry({ x: 0, y: 0, w: 1, h: 2 }, 1);
  const hit = windowHitTest([item]);
  expect(hit.at(0, 2)).toBeNull();
  expect(hit.at(0, 0)).toBe(item);
  expect(hit.at(0, 0)).toBe(item);
});
