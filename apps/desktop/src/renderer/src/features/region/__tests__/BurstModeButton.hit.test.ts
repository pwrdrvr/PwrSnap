// @vitest-environment node
//
// Hit testing for the Burst card, in real headless Chromium (jsdom does no
// layout, and the bug here was entirely about what the pointer is over).
//
// The broken promise: **a HUD control you can see under the pointer takes
// the click.** Hover Burst, let the card open, cross the card's rate and
// limit buttons, come back down to Burst and click — nothing happened. The
// card's invisible hover bridge (`.burst-card::before`) ran 28px down from
// the card, past the 12px gap and over the top 16px of the 28px rocker —
// across the card's full 268px width, so it also swallowed the top of Snap,
// Rec and the Shutter. A pointer returning from the card arrives at the
// top of the button first, so that was exactly where the click landed.
//
// Two checks, both styles:
//   1. Occlusion: with the card open, every point of every HUD control that
//      is not under the card's visible body hit-tests to that control.
//   2. A model of pointer paths (fast-check): moves with intermediate steps
//      across the button, card, rate/limit rows, the gap and the other
//      controls; rests of random length; clicks. Oracle per click: the
//      control visibly under the pointer gets it. Oracle per rest: resting
//      on Burst opens the card, resting off it (on another control or
//      away) closes it.
//
// The page clock is Playwright's, so the 350ms open / 300ms close delays
// cost nothing.
//
// Skipped where Playwright's Chromium is not installed — CI's unit lane
// among them. CI's guard for this bug is the Electron E2E in
// e2e/region-selector-ui.spec.ts ("hover Burst, cross the card ...").

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { chromium, type Browser, type Page } from "@playwright/test";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { BURST_CARD_CLOSE_MS, BURST_CARD_OPEN_MS } from "../BurstModeButton";

const hasChromium = (() => {
  try {
    const executable = chromium.executablePath();
    return typeof executable === "string" && executable.length > 0 && existsSync(executable);
  } catch {
    return false;
  }
})();

type HudStyle = "shutter" | "clapperboard";
/** `r` is the element's border radius: Chromium hit-tests the rounded shape. */
type Rect = { x: number; y: number; w: number; h: number; r?: number };
type Control = "snap" | "burst" | "record" | "capture" | "help";
type Geometry = {
  controls: Record<Control, Rect>;
  /** Burst's wrapper: where the card's `pointerenter` / `pointerleave` fire. */
  wrapper: Rect;
  /** The card's visible body, when open. */
  card: Rect | null;
  rates: Rect[];
  limits: Rect[];
};

const CONTROL_TESTIDS: Record<Control, string> = {
  snap: "region-hud-mode-snap",
  burst: "region-hud-mode-burst",
  record: "region-hud-mode-record",
  capture: "region-hud-capture",
  help: "region-hint-toggle"
};
const CONTROLS = Object.keys(CONTROL_TESTIDS) as Control[];

/**
 * Runs per style. 40 fits CI; search further locally with
 * PWRSNAP_BURST_HIT_RUNS=500 (and PWRSNAP_BURST_HIT_SEED / _PATH to replay).
 * The timeout grows with the count: a timed-out property keeps driving the
 * shared page underneath the next test.
 */
const MODEL_RUNS = Number(process.env.PWRSNAP_BURST_HIT_RUNS ?? 40);
const MODEL_TIMEOUT_MS = Math.max(120_000, MODEL_RUNS * 1_500);

let browser: Browser | undefined;
let page: Page | undefined;
let buildDir: string | undefined;

async function flushReact(p: Page): Promise<void> {
  // The page clock fakes timers and rAF; React's scheduler posts through a
  // MessageChannel, which it does not. A few round trips settle a commit
  // and the effects it schedules.
  await p.evaluate(
    () =>
      new Promise<void>((done) => {
        let n = 0;
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
          n++;
          if (n >= 4) done();
          else channel.port2.postMessage(0);
        };
        channel.port2.postMessage(0);
      })
  );
}

async function mount(p: Page, style: HudStyle): Promise<void> {
  // Park the pointer away from the HUD first, so the new mount starts
  // with nothing hovered.
  await p.mouse.move(2, 2);
  await p.evaluate((s) => window.__burstHitMount(s), style);
  // Faces load on first use, and a late one re-centres the whole HUD
  // under geometry already read. Lay out, then wait for every face.
  await p.evaluate(async () => {
    void document.body.offsetHeight;
    await document.fonts.ready;
  });
  await flushReact(p);
}

async function geometry(p: Page): Promise<Geometry> {
  return p.evaluate((ids) => {
    const rect = (el: Element): { x: number; y: number; w: number; h: number; r: number } => {
      const r = el.getBoundingClientRect();
      const radius = Number.parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0;
      return { x: r.left, y: r.top, w: r.width, h: r.height, r: Math.min(radius, r.width / 2, r.height / 2) };
    };
    const byId = (id: string): Element => {
      const el = document.querySelector(`[data-testid="${id}"]`);
      if (el === null) throw new Error(`missing ${id}`);
      return el;
    };
    const controls = Object.fromEntries(
      Object.entries(ids).map(([name, id]) => [name, rect(byId(id))])
    );
    const card = document.querySelector('[data-testid="region-hud-burst-card"]');
    return {
      controls,
      wrapper: rect(document.querySelector(".region-hud__burst")!),
      card: card === null ? null : rect(card),
      rates: [...document.querySelectorAll('[data-testid^="region-hud-burst-rate-"]')].map(rect),
      limits: [...document.querySelectorAll('[data-testid^="region-hud-burst-limit-"]')].map(rect)
    };
  }, CONTROL_TESTIDS) as Promise<Geometry>;
}

function inside(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
}

/** A point at fractions (fx, fy) of a rect, kept 1px inside its edge. */
function at(r: Rect, fx: number, fy: number): { x: number; y: number } {
  return { x: r.x + 1 + fx * Math.max(0, r.w - 2), y: r.y + 1 + fy * Math.max(0, r.h - 2) };
}

/**
 * True when (x, y) is on the element's rounded shape, 1px clear of its
 * edge (Chromium hit-tests border-radius, so a box corner is not the
 * control).
 */
function onShape(r: Rect, x: number, y: number): boolean {
  if (!inside(r, x, y)) return false;
  const radius = r.r ?? 0;
  if (radius <= 0) return true;
  const cx = Math.min(Math.max(x, r.x + radius), r.x + r.w - radius);
  const cy = Math.min(Math.max(y, r.y + radius), r.y + r.h - radius);
  return Math.hypot(x - cx, y - cy) <= radius - 1;
}


/** Which control's testid the element at (x, y) belongs to, if any. */
async function hitControl(p: Page, x: number, y: number): Promise<string | null> {
  return p.evaluate(
    ([px, py]) => {
      const el = document.elementFromPoint(px!, py!);
      return el?.closest("[data-testid]")?.getAttribute("data-testid") ?? null;
    },
    [x, y]
  );
}

async function openCard(p: Page): Promise<Geometry> {
  const g = await geometry(p);
  const c = at(g.controls.burst, 0.5, 0.5);
  await p.mouse.move(c.x, c.y);
  await p.clock.runFor(BURST_CARD_OPEN_MS + 10);
  await flushReact(p);
  const opened = await geometry(p);
  expect(opened.card, "resting on Burst opens the card").not.toBeNull();
  return opened;
}

beforeAll(async () => {
  if (!hasChromium) return;
  buildDir = mkdtempSync(join(tmpdir(), "pwrsnap-burst-hit-"));
  const { build } = await import("vite");
  await build({
    configFile: false,
    logLevel: "error",
    define: { "process.env.NODE_ENV": JSON.stringify("development") },
    build: {
      outDir: buildDir,
      emptyOutDir: false,
      cssCodeSplit: false,
      // Fonts inline as data URLs, so the page needs no server and the
      // clapperboard's text buttons measure with the real face.
      assetsInlineLimit: Number.MAX_SAFE_INTEGER,
      lib: {
        entry: resolve(__dirname, "burst-card-hit.fixture.tsx"),
        formats: ["iife"],
        name: "BurstCardHitFixture",
        fileName: () => "bundle.js"
      }
    }
  });
  const files = readdirSync(buildDir);
  const css = files.find((f) => f.endsWith(".css"));
  const js = readFileSync(join(buildDir, "bundle.js"), "utf8");
  const styles = css === undefined ? "" : readFileSync(join(buildDir, css), "utf8");

  browser = await chromium.launch({ headless: true });
  page = await browser.newPage({ viewport: { width: 1000, height: 600 } });
  await page.clock.install();
  await page.setContent(
    `<!doctype html><html><head><meta charset="utf-8"><style>${styles}</style></head>` +
      `<body style="margin:0;background:#333"><div id="root"></div></body></html>`
  );
  await page.addScriptTag({ content: js });
}, 120_000);

afterAll(async () => {
  await browser?.close();
  if (buildDir !== undefined) rmSync(buildDir, { recursive: true, force: true });
});

describe.skipIf(!hasChromium)("Burst card hit testing (headless Chromium)", () => {
  for (const style of ["shutter", "clapperboard"] as const) {
    test(`${style}: with the card open, every visible HUD control takes its own clicks`, async () => {
      const p = page!;
      await mount(p, style);
      const g = await openCard(p);
      const card = g.card!;
      const missed: string[] = [];
      for (const control of CONTROLS) {
        const r = g.controls[control];
        for (let ix = 0; ix <= 8; ix++) {
          for (let iy = 0; iy <= 8; iy++) {
            const { x, y } = at(r, ix / 8, iy / 8);
            if (!onShape(r, x, y) || inside(card, x, y)) continue;
            const hit = await hitControl(p, x, y);
            if (hit !== CONTROL_TESTIDS[control]) {
              missed.push(`${control} @(${x.toFixed(0)},${y.toFixed(0)}) hit ${hit ?? "nothing"}`);
            }
          }
        }
      }
      expect(missed).toEqual([]);
    });

    test(`${style}: the card's visible body never covers a HUD control`, async () => {
      const p = page!;
      await mount(p, style);
      const g = await openCard(p);
      const card = g.card!;
      for (const control of CONTROLS) {
        const r = g.controls[control];
        const overlaps = r.x < card.x + card.w && card.x < r.x + r.w && r.y < card.y + card.h && card.y < r.y + r.h;
        expect(overlaps, `${control} under the card`).toBe(false);
      }
    });

    test(`${style}: hover, cross the card, come back, click Burst (the report)`, async () => {
      const p = page!;
      await mount(p, style);
      const g = await openCard(p);
      // Up into the card, sweeping across the rate and limit rows
      // without pressing anything.
      const lastRate = at(g.rates.at(-1)!, 0.5, 0.5);
      const firstLimit = at(g.limits[0]!, 0.5, 0.5);
      await p.mouse.move(lastRate.x, lastRate.y, { steps: 6 });
      await p.mouse.move(firstLimit.x, firstLimit.y, { steps: 6 });
      await p.clock.runFor(200);
      // Back down to the top of the Burst button — the first part of it a
      // pointer coming from the card reaches — and click.
      const top = at(g.controls.burst, 0.5, 0.1);
      await p.mouse.move(top.x, top.y, { steps: 6 });
      await p.mouse.down();
      await p.mouse.up();
      await flushReact(p);
      expect(await p.evaluate(() => window.__burstHitLog)).toEqual(["burst"]);
      expect(
        await p.getAttribute('[data-testid="region-hud-mode-burst"]', "aria-pressed")
      ).toBe("true");
    });
  }

  // --- The model -------------------------------------------------------

  type Where =
    | { kind: "control"; control: Control; fx: number; fy: number }
    | { kind: "rate" | "limit"; i: number; fx: number; fy: number }
    | { kind: "card"; fx: number; fy: number }
    | { kind: "gap"; fx: number; fy: number }
    | { kind: "away" };
  type Op =
    | { op: "move"; where: Where; steps: number }
    /** Rest on Burst past the open delay: the card is open after it. */
    | { op: "hover"; fx: number; fy: number }
    | { op: "rest"; ms: number }
    | { op: "click"; where: Where; steps: number };

  const frac = fc.double({ min: 0, max: 1, noNaN: true });
  const where: fc.Arbitrary<Where> = fc.oneof(
    { weight: 6, arbitrary: fc.record({ kind: fc.constant("control" as const), control: fc.constantFrom(...CONTROLS), fx: frac, fy: frac }) },
    { weight: 3, arbitrary: fc.record({ kind: fc.constantFrom("rate" as const, "limit" as const), i: fc.nat(4), fx: frac, fy: frac }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("card" as const), fx: frac, fy: frac }) },
    { weight: 2, arbitrary: fc.record({ kind: fc.constant("gap" as const), fx: frac, fy: frac }) },
    { weight: 1, arbitrary: fc.constant({ kind: "away" as const }) }
  );
  const op: fc.Arbitrary<Op> = fc.oneof(
    { weight: 2, arbitrary: fc.record({ op: fc.constant("hover" as const), fx: frac, fy: frac }) },
    { weight: 4, arbitrary: fc.record({ op: fc.constant("move" as const), where, steps: fc.integer({ min: 1, max: 8 }) }) },
    {
      weight: 3,
      arbitrary: fc.record({
        op: fc.constant("rest" as const),
        ms: fc.oneof(fc.integer({ min: 0, max: 120 }), fc.integer({ min: 280, max: 420 }))
      })
    },
    { weight: 3, arbitrary: fc.record({ op: fc.constant("click" as const), where, steps: fc.integer({ min: 1, max: 8 }) }) }
  );

  /** Where a `Where` lands now, or null when it names a closed card's part. */
  function resolvePoint(g: Geometry, w: Where): { x: number; y: number } | null {
    switch (w.kind) {
      case "control":
        return at(g.controls[w.control], w.fx, w.fy);
      case "rate":
      case "limit": {
        const r = (w.kind === "rate" ? g.rates : g.limits)[w.i % 5];
        return r === undefined ? null : at(r, w.fx, w.fy);
      }
      case "card":
        return g.card === null ? null : at(g.card, w.fx, w.fy);
      case "gap": {
        // Between the card's bottom and the Burst button's top.
        if (g.card === null) return null;
        const b = g.controls.burst;
        const top = g.card.y + g.card.h;
        if (b.y - top < 2) return null;
        return { x: b.x + 1 + w.fx * (b.w - 2), y: top + 1 + w.fy * (b.y - top - 2) };
      }
      case "away":
        return { x: 2, y: 2 };
    }
  }

  async function runModel(p: Page, style: HudStyle, ops: readonly Op[]): Promise<void> {
    await mount(p, style);
    let pointer = { x: 2, y: 2 };
    let restedMs = 0;
    for (const o of ops) {
      if (o.op === "hover") {
        const g = await geometry(p);
        pointer = at(g.wrapper, o.fx, o.fy);
        await p.mouse.move(pointer.x, pointer.y, { steps: 3 });
        await p.clock.runFor(BURST_CARD_OPEN_MS + 10);
        await flushReact(p);
        restedMs = BURST_CARD_OPEN_MS + 10;
        expect((await geometry(p)).card, "resting on Burst opens the card").not.toBeNull();
        continue;
      }
      if (o.op === "rest") {
        await p.clock.runFor(o.ms);
        await flushReact(p);
        restedMs += o.ms;
        const g = await geometry(p);
        // Burst's hover area: its wrapper box, the card, and the gap
        // between them (the card's arrow and bridge live there).
        const onBurst = inside(g.wrapper, pointer.x, pointer.y);
        const inGap =
          g.card !== null &&
          pointer.y >= g.card.y + g.card.h &&
          pointer.y < g.wrapper.y &&
          pointer.x >= g.card.x &&
          pointer.x < g.card.x + g.card.w;
        const offEverything = !onBurst && !inGap && (g.card === null || !inside(g.card, pointer.x, pointer.y));
        if (onBurst && restedMs >= BURST_CARD_OPEN_MS + 1) {
          expect(g.card, "resting on Burst opens the card").not.toBeNull();
        }
        if (offEverything && restedMs >= BURST_CARD_CLOSE_MS + 1) {
          expect(g.card, `resting off Burst at (${pointer.x},${pointer.y}) closes the card`).toBeNull();
        }
        continue;
      }
      const g = await geometry(p);
      const point = resolvePoint(g, o.where);
      if (point === null) continue;
      if (o.op === "move") {
        await p.mouse.move(point.x, point.y, { steps: o.steps });
        await flushReact(p);
        pointer = point;
        restedMs = 0;
        continue;
      }
      // A click: what is visibly under the pointer must take it.
      await p.mouse.move(point.x, point.y, { steps: o.steps });
      await flushReact(p);
      pointer = point;
      restedMs = 0;
      const now = await geometry(p);
      let expected: string | null = null;
      if (now.card !== null && inside(now.card, point.x, point.y)) {
        const onRow = [...now.rates, ...now.limits].some((r) => onShape(r, point.x, point.y));
        if (onRow) expected = "burst-card-set";
        else continue; // The card's own text and padding take no action.
      } else {
        const control = CONTROLS.find((c) => onShape(now.controls[c], point.x, point.y));
        if (control === undefined) continue;
        // The fixture logs each control's click under its own name.
        expected = control;
      }
      const before = (await p.evaluate(() => window.__burstHitLog.length)) as number;
      await p.mouse.down();
      await p.mouse.up();
      await flushReact(p);
      const log = (await p.evaluate(() => window.__burstHitLog)) as string[];
      expect(log.slice(before), `click at (${point.x.toFixed(1)},${point.y.toFixed(1)})`).toEqual([expected]);
    }
  }

  // Shrunk counterexamples from the model, pinned. Each failed on the
  // 28px card-wide bridge.
  test("pinned (shutter): with the card open, the top-left of ? takes its click", async () => {
    await runModel(page!, "shutter", [
      { op: "hover", fx: 0, fy: 0 },
      { op: "click", where: { kind: "control", control: "help", fx: 0, fy: 0 }, steps: 1 }
    ]);
  });
  test("pinned (clapperboard): resting on the top of ? closes the card", async () => {
    await runModel(page!, "clapperboard", [
      { op: "hover", fx: 0, fy: 0 },
      { op: "move", where: { kind: "control", control: "help", fx: 0.5, fy: 0 }, steps: 1 },
      { op: "rest", ms: BURST_CARD_CLOSE_MS + 1 }
    ]);
  });
  test("pinned (shutter): resting on the top of Snap closes the card", async () => {
    await runModel(page!, "shutter", [
      { op: "hover", fx: 0.5, fy: 0.5 },
      { op: "move", where: { kind: "control", control: "snap", fx: 0.5, fy: 0 }, steps: 2 },
      { op: "rest", ms: BURST_CARD_CLOSE_MS + 1 }
    ]);
  });

  for (const style of ["shutter", "clapperboard"] as const) {
    test(`${style}: model — pointer paths through the card; what you see under the pointer takes the click`, async () => {
      const p = page!;
      await fc.assert(
        fc.asyncProperty(fc.array(op, { minLength: 1, maxLength: 24 }), async (ops) => {
          await runModel(p, style, ops);
        }),
        {
          numRuns: MODEL_RUNS,
          ...(process.env.PWRSNAP_BURST_HIT_SEED !== undefined
            ? { seed: Number(process.env.PWRSNAP_BURST_HIT_SEED) }
            : {}),
          ...(process.env.PWRSNAP_BURST_HIT_PATH !== undefined ? { path: process.env.PWRSNAP_BURST_HIT_PATH } : {})
        }
      );
    }, MODEL_TIMEOUT_MS);
  }
});
