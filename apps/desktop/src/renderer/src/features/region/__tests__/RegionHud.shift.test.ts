// @vitest-environment node
//
// Layout shift in the selector HUD, in real headless Chromium on the real
// RegionSelector (jsdom does no layout).
//
// The broken promise: **choosing a mode does not move the HUD under the
// pointer.** Choosing Burst or Record brings out the sources — the
// Shutter's wing, the Clapperboard's slate — and the centred,
// bottom-anchored HUD re-centred and grew upward around them: Snap → Burst
// moved the Shutter's rocker 38px left (the pointer that had clicked Burst
// was then on Rec), Snap → Record 161px; the Clapperboard rose 57px and
// its commit button slid 111px right.
//
// The oracle, after every step of a generated sequence of mode clicks
// (real pointer), B / R / S keys and F / L rate and limit steps, in both
// HUD styles: the core — the three mode buttons and the commit — sits
// exactly where it sat in Snap, and the button a click chose is still the
// one under the pointer. "?" and the sources may move; they are not the
// core. Fixture: region-hud-shift.fixture.tsx (main's side of the preload
// API stubbed, the app's real stylesheet).
//
// Skipped where Playwright's Chromium is not installed (CI's unit lane).

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const hasChromium = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();

type HudStyle = "shutter" | "clapperboard";
type Box = { x: number; y: number; w: number; h: number };

const TRACKED = {
  hud: '[data-testid="region-hud"]',
  snap: '[data-testid="region-hud-mode-snap"]',
  burst: '[data-testid="region-hud-mode-burst"]',
  record: '[data-testid="region-hud-mode-record"]',
  capture: '[data-testid="region-hud-capture"]',
  help: '[data-testid="region-hint-toggle"]'
} as const;
type Tracked = keyof typeof TRACKED;

let browser: Browser | undefined;
let buildDir: string | undefined;
let bundle: { js: string; css: string } | undefined;

async function boxes(p: Page): Promise<Record<Tracked, Box | null>> {
  return p.evaluate((sel) => {
    const out: Record<string, { x: number; y: number; w: number; h: number } | null> = {};
    for (const [k, s] of Object.entries(sel)) {
      const el = document.querySelector(s);
      if (el === null) {
        out[k] = null;
        continue;
      }
      const r = el.getBoundingClientRect();
      out[k] = { x: r.left, y: r.top, w: r.width, h: r.height };
    }
    return out;
  }, TRACKED) as Promise<Record<Tracked, Box | null>>;
}

async function settle(p: Page): Promise<void> {
  await p.evaluate(
    () =>
      new Promise<void>((done) => {
        requestAnimationFrame(() => requestAnimationFrame(() => done()));
      })
  );
  await p.evaluate(async () => {
    await document.fonts.ready;
  });
}

async function openSelector(style: HudStyle): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width: 1440, height: 900 } });
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>${bundle!.css}</style></head>` +
      `<body><div id="root"></div></body></html>`
  );
  await page.addScriptTag({ content: bundle!.js });
  await page.evaluate((s) => {
    window.__hud.emit("mode", {
      mode: "auto",
      quickCaptureAction: "ask",
      burstOffered: true,
      hudStyle: s,
      cursor: true,
      sources: { microphone: true, systemAudio: true },
      cameraOffered: true
    });
    window.__hud.emit("snapshot", { windows: [], displayBounds: { width: innerWidth, height: innerHeight } });
  }, style);
  await settle(page);
  // Latch a region: the chooser comes out.
  await page.mouse.move(400, 250);
  await page.mouse.down();
  await page.mouse.move(900, 600, { steps: 8 });
  await page.mouse.up();
  await settle(page);
  return page;
}

beforeAll(async () => {
  if (!hasChromium) return;
  buildDir = mkdtempSync(join(tmpdir(), "pwrsnap-hud-shift-"));
  const { build } = await import("vite");
  await build({
    configFile: false,
    logLevel: "error",
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      outDir: buildDir,
      emptyOutDir: false,
      cssCodeSplit: false,
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      lib: {
        entry: resolve(__dirname, "region-hud-shift.fixture.tsx"),
        formats: ["iife"],
        name: "RegionHudShiftFixture",
        fileName: () => "bundle.js"
      }
    }
  });
  const files = readdirSync(buildDir);
  const css = files.find((f) => f.endsWith(".css"));
  bundle = {
    js: readFileSync(join(buildDir, "bundle.js"), "utf8"),
    css: css === undefined ? "" : readFileSync(join(buildDir, css), "utf8")
  };
  browser = await chromium.launch({
    headless: true,
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"]
  });
}, 180_000);

afterAll(async () => {
  await browser?.close();
  if (buildDir !== undefined) rmSync(buildDir, { recursive: true, force: true });
});

const CORE: readonly Tracked[] = ["snap", "burst", "record", "capture"];

type Op =
  | { readonly kind: "click"; readonly mode: "snap" | "burst" | "record" }
  | { readonly kind: "key"; readonly key: "b" | "r" | "s" | "f" | "l" | "F" | "L" };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  fc.record({ kind: fc.constant("click" as const), mode: fc.constantFrom("snap" as const, "burst" as const, "record" as const) }),
  fc.record({ kind: fc.constant("key" as const), key: fc.constantFrom("b" as const, "r" as const, "s" as const, "f" as const, "l" as const, "F" as const, "L" as const) })
);

function moved(a: Box, b: Box): boolean {
  return Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5 || Math.abs(a.w - b.w) > 0.5 || Math.abs(a.h - b.h) > 0.5;
}

/** Runs `ops` from Snap and checks the core after each. */
async function runOps(p: Page, home: Record<Tracked, Box | null>, ops: readonly Op[]): Promise<void> {
  const trace: string[] = [];
  await p.keyboard.press("s");
  await settle(p);
  for (const op of ops) {
    trace.push(op.kind === "click" ? `click ${op.mode}` : `key ${op.key}`);
    let point: { x: number; y: number } | null = null;
    if (op.kind === "click") {
      const b = (await boxes(p))[op.mode]!;
      point = { x: b.x + b.w / 2, y: b.y + b.h / 2 };
      await p.mouse.click(point.x, point.y);
    } else {
      await p.keyboard.press(op.key);
    }
    await settle(p);
    const now = await boxes(p);
    const where = trace.join(" → ");
    for (const k of CORE) {
      expect(now[k], `${k} after ${where}`).not.toBeNull();
      if (moved(now[k]!, home[k]!)) {
        expect.fail(
          `${k} moved after ${where}: ${JSON.stringify(home[k])} → ${JSON.stringify(now[k])}`
        );
      }
    }
    if (op.kind === "click" && point !== null) {
      const under = await p.evaluate(
        ([x, y]) => document.elementFromPoint(x!, y!)?.closest("[data-testid]")?.getAttribute("data-testid") ?? null,
        [point.x, point.y]
      );
      expect(under, `under the pointer after ${where}`).toBe(TRACKED[op.mode].slice('[data-testid="'.length, -2));
    }
  }
}

describe.skipIf(!hasChromium)("selector HUD layout shift (headless Chromium)", () => {
  for (const style of ["shutter", "clapperboard"] as const) {
    test(`${style}: Snap → Burst → Record by click moves no core control`, async () => {
      const p = await openSelector(style);
      try {
        const home = await boxes(p);
        await runOps(p, home, [
          { kind: "click", mode: "burst" },
          { kind: "click", mode: "record" },
          { kind: "click", mode: "snap" }
        ]);
      } finally {
        await p.close();
      }
    }, 60_000);

    test(`${style}: any sequence of mode clicks, mode keys and rate / limit steps keeps the core still`, async () => {
      const p = await openSelector(style);
      try {
        const home = await boxes(p);
        await fc.assert(
          fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
            await runOps(p, home, ops);
          }),
          { numRuns: Number(process.env.PWRSNAP_HUD_SHIFT_RUNS ?? 25) }
        );
      } finally {
        await p.close();
      }
    }, 180_000);
  }

  // The pin must hold from the commit itself, not from the next frame: an
  // input event (the second click of a quick double-click, an E2E's read)
  // can land between a mode's commit and the frame a ResizeObserver waits
  // for. Click and measure in one task, with no frame in between.
  for (const style of ["shutter", "clapperboard"] as const) {
    test(`${style}: the core is still in the same task as the click that changed the mode`, async () => {
      const p = await openSelector(style);
      try {
        await p.keyboard.press("s");
        await settle(p);
        const drift = await p.evaluate(async (sel) => {
          const rectOf = (s: string): DOMRect => document.querySelector(s)!.getBoundingClientRect();
          const out: string[] = [];
          for (const mode of ["burst", "record", "snap"] as const) {
            const before = rectOf(sel.burst);
            const button = document.querySelector<HTMLElement>(sel[mode])!;
            button.click();
            // React may commit in a microtask; wait for it with microtasks
            // only, so no frame can run in between.
            for (let i = 0; i < 100 && button.getAttribute("aria-pressed") !== "true"; i += 1) {
              await Promise.resolve();
            }
            if (button.getAttribute("aria-pressed") !== "true") {
              out.push(`${mode}: not chosen within the task`);
              continue;
            }
            const after = rectOf(sel.burst);
            if (Math.abs(after.left - before.left) > 0.5 || Math.abs(after.top - before.top) > 0.5) {
              out.push(`${mode}: burst ${before.left},${before.top} → ${after.left},${after.top}`);
            }
          }
          return out;
        }, TRACKED);
        expect(drift).toEqual([]);
      } finally {
        await p.close();
      }
    }, 60_000);
  }

  test("the core sits on the screen's centre line", async () => {
    for (const style of ["shutter", "clapperboard"] as const) {
      const p = await openSelector(style);
      try {
        const b = await boxes(p);
        const centre = (b.snap!.x + b.capture!.x + b.capture!.w) / 2;
        expect(Math.abs(centre - 1440 / 2), style).toBeLessThanOrEqual(1);
      } finally {
        await p.close();
      }
    }
  }, 60_000);
});

// --- The wider model -------------------------------------------------------
//
// Everything that can change the HUD's width, on any screen width, with the
// HUD measured in the same task as the change wherever the change can be
// made from inside the page (mode and source keys, clicks), so a pin that
// waits for a frame fails here exactly as it did in macOS CI.
//
// The oracle is the placement rule itself, computed from on-screen rects
// (the implementation reads layout offsets): the core — rocker to commit —
// is centred on the screen unless that would push the HUD past the 24px
// margin, where it stops at the margin; a HUD as wide as the margins allow
// is simply centred. And when the core is unclamped both before and after a
// step, it has not moved at all.

const MARGIN = 24;

const WINDOWS = [
  { windowId: 11, appName: "Crunchy Oat Squares Editor", rect: { x: 20, y: 20, w: 180, h: 140 } },
  { windowId: 12, appName: "Honey Loops", rect: { x: 220, y: 20, w: 180, h: 140 } },
  { windowId: 13, appName: "Marshmallow Stars Preview Window", rect: { x: 420, y: 20, w: 180, h: 140 } }
].map((w) => ({
  pid: w.windowId,
  bundleId: `com.example.cereal${w.windowId}`,
  title: null,
  ownedByUs: false,
  zIndex: 0,
  rawRect: w.rect,
  ...w
}));

type ModelOp =
  | { readonly kind: "click"; readonly target: "snap" | "burst" | "record" | "help" }
  | { readonly kind: "key"; readonly key: "b" | "r" | "s" | "c" | "m" | "a" | "t" | "k" | "f" | "l"; readonly shift: boolean }
  | { readonly kind: "pick"; readonly win: 0 | 1 | 2 }
  | { readonly kind: "hoverBurst" }
  | { readonly kind: "leave" };

const modelOpArb: fc.Arbitrary<ModelOp> = fc.oneof(
  { weight: 4, arbitrary: fc.record({ kind: fc.constant("click" as const), target: fc.constantFrom("snap" as const, "burst" as const, "record" as const, "help" as const) }) },
  { weight: 5, arbitrary: fc.record({ kind: fc.constant("key" as const), key: fc.constantFrom("b" as const, "r" as const, "s" as const, "c" as const, "m" as const, "a" as const, "t" as const, "k" as const, "f" as const, "l" as const), shift: fc.boolean() }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pick" as const), win: fc.constantFrom(0 as const, 1 as const, 2 as const) }) },
  { weight: 1, arbitrary: fc.constant({ kind: "hoverBurst" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "leave" as const }) }
);

type Placement = {
  readonly vw: number;
  /** Null while no HUD is shown (the last pick was unpicked). */
  readonly hud: Box | null;
  /** Core boxes; null when the rocker is not shown. */
  readonly core: Record<"snap" | "burst" | "record" | "capture", Box | null> | null;
};

async function openModel(style: HudStyle, width: number, start: "drag" | "pick"): Promise<Page> {
  const page = await browser!.newPage({ viewport: { width, height: 900 } });
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>${bundle!.css}</style></head>` +
      `<body><div id="root"></div></body></html>`
  );
  await page.addScriptTag({ content: bundle!.js });
  await page.evaluate(
    ([s, windows]) => {
      window.__hud.emit("mode", {
        mode: "auto",
        quickCaptureAction: "ask",
        burstOffered: true,
        hudStyle: s,
        cursor: true,
        sources: { microphone: true, systemAudio: true },
        cameraOffered: true
      });
      window.__hud.emit("snapshot", { windows, displayBounds: { width: innerWidth, height: innerHeight } });
    },
    [style, WINDOWS] as const
  );
  await settle(page);
  if (start === "drag") {
    await page.mouse.move(width * 0.3, 260);
    await page.mouse.down();
    await page.mouse.move(width * 0.6, 460, { steps: 6 });
    await page.mouse.up();
  } else {
    const r = WINDOWS[0]!.rect;
    await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
  }
  await settle(page);
  return page;
}

/**
 * Runs one in-page step and measures in the same task: React may commit in
 * a microtask, so the step is followed by microtasks only — no frame.
 */
async function stepInPage(p: Page, op: ModelOp | null): Promise<Placement> {
  return p.evaluate(
    async ([o, sel]) => {
      if (o !== null && o.kind === "click") {
        const id = o.target === "help" ? '[data-testid="region-hint-toggle"]' : sel[o.target];
        const el = document.querySelector<HTMLElement>(id);
        if (el !== null && el.getAttribute("aria-disabled") !== "true") el.click();
      } else if (o !== null && o.kind === "key") {
        const key = o.shift ? o.key.toUpperCase() : o.key;
        window.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey: o.shift, bubbles: true, cancelable: true }));
        window.dispatchEvent(new KeyboardEvent("keyup", { key, shiftKey: o.shift, bubbles: true, cancelable: true }));
      }
      for (let i = 0; i < 20; i += 1) await Promise.resolve();
      const box = (s: string): { x: number; y: number; w: number; h: number } | null => {
        const el = document.querySelector(s);
        if (el === null) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left, y: r.top, w: r.width, h: r.height };
      };
      const hasRocker = document.querySelector(".region-hud__mode") !== null;
      return {
        vw: window.innerWidth,
        hud: box(sel.hud),
        core: hasRocker
          ? { snap: box(sel.snap), burst: box(sel.burst), record: box(sel.record), capture: box(sel.capture) }
          : null
      };
    },
    [op, TRACKED] as const
  ) as Promise<Placement>;
}

/** Where the rule puts the HUD's left edge, from its own on-screen parts. */
function expectedHudLeft(pl: Placement & { hud: Box }): { left: number; clamped: boolean } {
  const { vw, hud } = pl;
  const centred = (vw - hud.w) / 2;
  if (pl.core === null || pl.core.snap === null || pl.core.capture === null) return { left: centred, clamped: false };
  if (hud.w >= vw - 2 * MARGIN - 1) return { left: centred, clamped: true };
  const coreCentre = (pl.core.snap.x + pl.core.capture.x + pl.core.capture.w) / 2 - hud.x;
  const ideal = vw / 2 - coreCentre;
  const lo = MARGIN;
  const hi = vw - MARGIN - hud.w;
  const left = Math.max(lo, Math.min(hi, ideal));
  return { left, clamped: Math.abs(left - ideal) > 1 };
}

function hasHud(pl: Placement): pl is Placement & { hud: Box } {
  return pl.hud !== null;
}

function checkPlacement(prev: Placement | null, now: Placement, where: string): void {
  if (!hasHud(now)) return;
  // Within 2px: the pin works in whole layout pixels (offsetLeft, offsetWidth,
  // a rounded offset) and the rects are fractional. Stillness below is exact.
  const exp = expectedHudLeft(now);
  expect(Math.abs(now.hud.x - exp.left), `HUD left after ${where}: ${now.hud.x} vs ${exp.left}`).toBeLessThanOrEqual(2);
  expect(now.hud.x, `HUD inside the left margin after ${where}`).toBeGreaterThanOrEqual(MARGIN - 1);
  expect(now.hud.x + now.hud.w, `HUD inside the right margin after ${where}`).toBeLessThanOrEqual(now.vw - MARGIN + 1);
  if (prev === null || !hasHud(prev) || prev.core === null || now.core === null) return;
  if (expectedHudLeft(prev).clamped || exp.clamped) return;
  for (const k of ["snap", "burst", "record", "capture"] as const) {
    const a: Box | null = prev.core[k];
    const b: Box | null = now.core[k];
    if (a === null || b === null) continue;
    if (Math.abs(a.x - b.x) > 0.5 || Math.abs(a.y - b.y) > 0.5) {
      expect.fail(`${k} moved after ${where}: ${JSON.stringify(a)} → ${JSON.stringify(b)}`);
    }
  }
}

async function runModel(style: HudStyle, width: number, start: "drag" | "pick", ops: readonly ModelOp[]): Promise<void> {
  const p = await openModel(style, width, start);
  try {
    const trace: string[] = [`${style} @${width} from ${start}`];
    let prev = await stepInPage(p, null);
    checkPlacement(null, prev, trace.join(" → "));
    for (const op of ops) {
      trace.push(
        op.kind === "click" ? `click ${op.target}`
        : op.kind === "key" ? `key ${op.shift ? op.key.toUpperCase() : op.key}`
        : op.kind === "pick" ? `pick ${op.win}`
        : op.kind
      );
      if (op.kind === "pick") {
        const r = WINDOWS[op.win]!.rect;
        await p.mouse.click(r.x + r.w / 2, r.y + r.h / 2);
      } else if (op.kind === "hoverBurst") {
        const b = (await boxes(p)).burst;
        if (b !== null) {
          await p.mouse.move(b.x + b.w / 2, b.y + b.h / 2, { steps: 3 });
          await p.waitForTimeout(350);
        }
      } else if (op.kind === "leave") {
        await p.mouse.move(width / 2, 230, { steps: 3 });
        await p.waitForTimeout(350);
      }
      const now = await stepInPage(p, op.kind === "click" || op.kind === "key" ? op : null);
      checkPlacement(prev, now, trace.join(" → "));
      // A frame later nothing may have moved either (a late observer).
      await settle(p);
      const later = await stepInPage(p, null);
      checkPlacement(now, later, `${trace.join(" → ")} (next frame)`);
      prev = later;
    }
  } finally {
    await p.close();
  }
}

describe.skipIf(!hasChromium)("selector HUD placement model (headless Chromium)", () => {
  for (const style of ["shutter", "clapperboard"] as const) {
    test(`${style}: any HUD change on any screen width keeps the core where the placement rule puts it`, async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(1440, 1024, 800, 640, 520),
          fc.constantFrom("drag" as const, "pick" as const),
          fc.array(modelOpArb, { minLength: 1, maxLength: 10 }),
          async (width, start, ops) => {
            await runModel(style, width, start, ops);
          }
        ),
        { numRuns: Number(process.env.PWRSNAP_HUD_MODEL_RUNS ?? 12) }
      );
    }, 600_000);
  }
});
