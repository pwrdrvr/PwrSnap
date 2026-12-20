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
