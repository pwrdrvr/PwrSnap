// The rule: the toast's countdown runs only while the pointer is outside
// the window. The rail beside the toast is inside, so a pointer resting on
// it holds the countdown — including right after a thumb on it was
// clicked, when the toast swaps to that snap under a pointer that never
// moved. The toast closes onto the edge tabs once the pointer has spent
// DOCK_TUCK_COUNTDOWN_MS outside the window since the toast showing it
// was opened, and never sooner.
//
// Real components: FloatOverHost, its rail and the toast, with main's
// state channel and command bus faked to answer the way main does
// (`float-over:open` comes back as `show-loaded`). Modeled: the pointer,
// as Chromium delivers it — boundary events (mouseover/mouseout, with
// `relatedTarget: null` across the window edge), mousemove hit-tested by
// `elementFromPoint`, and the hover recompute after a DOM change, which
// sends `mouseover` only when the node under a still pointer is replaced.
// A new capture hides the window first (no events at all) and leaves the
// pointer wherever the selection ended, modeled as outside.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import fc from "fast-check";
import {
  EVENT_CHANNELS,
  type CaptureEnrichment,
  type CaptureRecord,
  type Settings
} from "@pwrsnap/shared";
import { TUCK_EXIT_MS } from "../FloatOver";
import { FloatOverHost } from "../FloatOverHost";
import { DOCK_TUCK_COUNTDOWN_MS } from "../float-over-dock-model";

type Where = "outside" | "rail" | "toast";

type Step =
  | { readonly kind: "move"; readonly to: Where }
  /** Rest on a thumb in the rail and click it; main opens that snap. */
  | { readonly kind: "railClick"; readonly pick: number }
  /** Main opens a snap on its own (an agent, the dock's ⋮ +N tab). */
  | { readonly kind: "mainOpen"; readonly pick: number }
  /** A new capture: chrome hide, selector, then the new toast. */
  | { readonly kind: "newCapture" }
  /**
   * The window loses focus (main re-showing it, another app activating),
   * which drops every hover hold, and then the pointer moves — perhaps
   * only within the node it is on. The move must restore the hold.
   */
  | { readonly kind: "blurThenMove"; readonly to: Where }
  | { readonly kind: "wait"; readonly ms: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  fc.record({ kind: fc.constant("move" as const), to: fc.constantFrom<Where>("outside", "rail", "toast") }),
  fc.record({ kind: fc.constant("railClick" as const), pick: fc.nat(8) }),
  fc.record({ kind: fc.constant("mainOpen" as const), pick: fc.nat(8) }),
  fc.constant<Step>({ kind: "newCapture" }),
  fc.record({ kind: fc.constant("blurThenMove" as const), to: fc.constantFrom<Where>("outside", "rail", "toast") }),
  fc.record({
    kind: fc.constant("wait" as const),
    ms: fc.oneof(fc.integer({ min: 1, max: 1500 }), fc.integer({ min: 1, max: DOCK_TUCK_COUNTDOWN_MS + 1000 }))
  })
);

const settings = {
  codex: { mode: "auto", pinnedPath: "", profile: "", captionModel: "" },
  ai: {
    enabled: true,
    consentAcceptedAt: "2026-09-01T00:00:00.000Z",
    budgetSafetyDisabledAt: null,
    autoAcceptSuggestions: false,
    defaults: { libraryChat: {}, sizzleChat: {}, enrichment: {} }
  },
  storage: { filenameTimestampZone: "local", capturesLocation: "documents" },
  experimental: { processSplit: true, dpiAwareExport: false, allowRetinaExport: true }
} as unknown as Settings;

const codexSnapshot = {
  candidates: [{ path: "codex", source: "path", version: "1.0.0", available: true }],
  resolvedPath: "codex",
  auth: { status: "authenticated", testedAt: "2026-09-01T00:00:00.000Z", durationMs: 1, detail: "" },
  refreshedAt: "2026-09-01T00:00:00.000Z"
};

// The model has answered every snap, so nothing in flight holds a toast.
function answered(captureId: string): CaptureEnrichment {
  return {
    captureId,
    latestRunId: `run_${captureId}`,
    status: "completed",
    error: null,
    ocrText: null,
    suggestedTitle: null,
    acceptedTitle: null,
    titleAcceptedAt: null,
    suggestedFilenameStem: null,
    acceptedFilenameStem: null,
    filenameAcceptedAt: null,
    suggestedDescription: null,
    acceptedDescription: null,
    descriptionAcceptedAt: null,
    suggestedTags: [],
    acceptedTags: []
  };
}

function record(id: string, minute: number): CaptureRecord {
  return {
    id,
    kind: "image",
    captured_at: `2026-09-27T10:${String(minute).padStart(2, "0")}:00.000Z`,
    legacy_src_path: `/tmp/${id}.png`,
    bundle_path: null,
    flat_png_path: null,
    bundle_modified_at: null,
    bundle_format_version: 2,
    bundle_edits_version: 0,
    width_px: 1280,
    height_px: 800,
    device_pixel_ratio: 1,
    byte_size: 1000,
    sha256: `sha_${id}`,
    source_app_bundle_id: null,
    source_app_name: "Toaster",
    source_window_title: null,
    edits_version: 0,
    has_alpha: false,
    deleted_at: null,
    video: null
  };
}

type Harness = {
  push: (channel: string, payload: unknown) => void;
  library: CaptureRecord[];
  /** Closes the toast asked for: `float-over:tuck` that is not markOnly. */
  closes: () => number;
  opens: () => string[];
};

function installApi(): Harness {
  const subscribers = new Map<string, Set<(payload: unknown) => void>>();
  const library: CaptureRecord[] = [];
  const dispatch = vi.fn(async (name: string, req: Record<string, unknown>) => {
    switch (name) {
      case "float-over:capabilities":
        return { ok: true, value: { dock: true } };
      case "float-over:tuck":
        return { ok: true, value: { docked: true } };
      case "settings:read":
        return { ok: true, value: settings };
      case "settings:refreshCodexDiscovery":
        return { ok: true, value: codexSnapshot };
      case "capture:presetMetrics":
        return { ok: true, value: { metrics: [] } };
      case "codex:enrichment":
        return { ok: true, value: answered(req.captureId as string) };
      case "library:list": {
        const rows = [...library].sort((a, b) => (a.captured_at < b.captured_at ? 1 : -1));
        return { ok: true, value: { rows, nextCursor: null } };
      }
      case "library:listByIds":
        return { ok: true, value: { rows: library.filter((row) => (req.ids as string[]).includes(row.id)) } };
      case "library:byId":
        return { ok: true, value: library.find((row) => row.id === req.id) ?? null };
      default:
        return { ok: true, value: undefined };
    }
  });
  window.pwrsnapApi = {
    dispatch,
    on: (channel: string, handler: (payload: unknown) => void) => {
      const set = subscribers.get(channel) ?? new Set();
      set.add(handler);
      subscribers.set(channel, set);
      return () => {
        set.delete(handler);
      };
    },
    requestFloatOverResize: vi.fn(),
    requestFloatOverDockDrag: vi.fn(),
    requestFloatOverState: vi.fn(),
    ackFloatOverDockResize: vi.fn(),
    setFloatOverPassThrough: vi.fn(),
    startCaptureDrag: vi.fn()
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
  const callsOf = (verb: string): Record<string, unknown>[] =>
    dispatch.mock.calls.filter(([name]) => name === verb).map(([, req]) => req);
  return {
    push(channel, payload) {
      for (const handler of subscribers.get(channel) ?? []) handler(payload);
    },
    library,
    closes: () => callsOf("float-over:tuck").filter((req) => req.markOnly !== true).length,
    opens: () => callsOf("float-over:open").map((req) => req.captureId as string)
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
}

async function settle(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  await flush();
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "requestAnimationFrame", "cancelAnimationFrame", "Date"]
  });
  vi.stubGlobal("ResizeObserver", class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/**
 * The model, in continuous time: how much countdown the toast on screen
 * has spent with the pointer outside, and when the current stretch
 * outside began (null while the pointer is inside).
 */
type Model = { t: number; where: Where; spent: number; outsideSince: number | null };

function deadline(m: Model): number | null {
  return m.outsideSince === null ? null : m.outsideSince + (DOCK_TUCK_COUNTDOWN_MS - m.spent);
}

function pointTo(m: Model, where: Where): void {
  if (where === m.where) return;
  if (m.where === "outside" && m.outsideSince !== null) m.spent += m.t - m.outsideSince;
  m.where = where;
  m.outsideSince = where === "outside" ? m.t : null;
}

/** A new toast: a fresh countdown, run only if the pointer is outside. */
function newToast(m: Model): void {
  m.spent = 0;
  m.outsideSince = m.where === "outside" ? m.t : null;
}

async function replay(steps: readonly Step[]): Promise<void> {
  const api = installApi();
  for (let i = 1; i <= 4; i += 1) api.library.push(record(`cap_${i}`, i));
  let nextCapture = 5;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  const m: Model = { t: 0, where: "outside", spent: 0, outsideSince: 0 };
  // The rail thumb the pointer rests on, while it is on the rail.
  let railThumb = 0;

  const railItems = (): HTMLElement[] =>
    Array.from(container.querySelectorAll<HTMLElement>(".fo-rail__item"));
  const toast = (): HTMLElement | null => container.querySelector<HTMLElement>(".fo");
  const elementAt = (where: Where): HTMLElement | null => {
    if (where === "toast") return toast();
    if (where === "rail") return railItems()[railThumb] ?? null;
    return null;
  };
  // jsdom has no layout; hit-testing answers with what the pointer is on.
  let pointerEl: HTMLElement | null = null;
  document.elementFromPoint = () => pointerEl;

  /** What Chromium delivers when the pointer crosses from one node to another. */
  const cross = async (to: HTMLElement | null): Promise<void> => {
    const from = pointerEl;
    if (from === to) {
      // A move within the node: no boundary events, only the move.
      if (to !== null) {
        await act(async () => {
          to.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        });
      }
      return;
    }
    await act(async () => {
      // Hit testing already answers with the new node when these fire.
      pointerEl = to;
      if (from !== null && from.isConnected) {
        from.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: to }));
      }
      if (to !== null) {
        to.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: from?.isConnected ? from : null }));
        to.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      }
    });
  };

  /**
   * Chromium's hover recompute after the DOM changed under a pointer that
   * did not move: a replaced node gets a mouseover; the same node gets
   * nothing.
   */
  const recomputeHover = async (): Promise<void> => {
    const now = elementAt(m.where);
    if (now === pointerEl) return;
    const stale = pointerEl;
    await act(async () => {
      pointerEl = now;
      if (now !== null) {
        now.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: stale?.isConnected ? stale : null }));
      }
    });
  };

  const showLoaded = async (captureId: string, withRecord: boolean): Promise<void> => {
    const row = api.library.find((candidate) => candidate.id === captureId);
    await act(async () => {
      api.push(EVENT_CHANNELS.floatOverState, {
        kind: "show-loaded",
        captureId,
        ...(withRecord && row !== undefined ? { record: row } : {})
      });
    });
    await flush();
    newToast(m);
    await recomputeHover();
  };

  const nonCurrent = (pick: number): number | null => {
    const items = railItems();
    const candidates = items
      .map((item, index) => ({ item, index }))
      .filter(({ item }) => !item.classList.contains("is-current"));
    const chosen = candidates[pick % Math.max(1, candidates.length)];
    return chosen === undefined ? null : chosen.index;
  };

  try {
    await act(async () => {
      root.render(createElement(FloatOverHost));
    });
    await flush();
    await showLoaded("cap_4", true);
    expect(railItems().length).toBeGreaterThanOrEqual(2);

    for (const step of steps) {
      if (step.kind === "move") {
        if (step.to === "rail") railThumb = 0;
        await cross(elementAt(step.to));
        pointTo(m, step.to);
      } else if (step.kind === "blurThenMove") {
        await act(async () => {
          window.dispatchEvent(new Event("blur"));
        });
        if (step.to === "rail" && m.where !== "rail") railThumb = 0;
        await cross(elementAt(step.to));
        // No time passes between the two, so the model only sees the move.
        pointTo(m, step.to);
      } else if (step.kind === "railClick") {
        const index = nonCurrent(step.pick);
        if (index === null) continue;
        railThumb = index;
        const thumb = railItems()[index]!;
        await cross(thumb);
        pointTo(m, "rail");
        const captureId = thumb.dataset.captureId!;
        const before = api.opens().length;
        await act(async () => {
          thumb.click();
        });
        expect(api.opens().slice(before)).toEqual([captureId]);
        // Main answers `float-over:open` with `show-loaded`, no record.
        await showLoaded(captureId, false);
      } else if (step.kind === "mainOpen") {
        const index = nonCurrent(step.pick);
        if (index === null) continue;
        await showLoaded(railItems()[index]!.dataset.captureId!, false);
      } else if (step.kind === "newCapture") {
        // The chrome hide parks the window: no pointer events reach it,
        // and the selection ends somewhere else.
        await act(async () => {
          api.push(EVENT_CHANNELS.floatOverState, { kind: "cancel", chromeHide: true });
        });
        await flush();
        await act(async () => {
          api.push(EVENT_CHANNELS.floatOverState, { kind: "show-idle" });
        });
        await flush();
        pointerEl = null;
        pointTo(m, "outside");
        const id = `cap_${nextCapture}`;
        api.library.push(record(id, nextCapture));
        nextCapture += 1;
        await showLoaded(id, true);
      } else {
        const end = m.t + step.ms;
        const due = deadline(m);
        if (due !== null && end >= due) {
          // The bar reaches zero in this wait: it closes within a frame of
          // the deadline, after the fold.
          await settle(end - m.t);
          if (end < due + TUCK_EXIT_MS) expect(api.closes()).toBe(0);
          await settle(Math.max(0, due + 16 + TUCK_EXIT_MS + 1 - end));
          expect(api.closes()).toBe(1);
          return;
        }
        await settle(step.ms);
        m.t = end;
      }
      // Never closed while the model says the countdown has time left.
      expect(api.closes(), `pointer ${m.where} at t=${m.t}`).toBe(0);
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  }
}

test("the countdown runs only while the pointer is outside the window, across rail opens", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(stepArb, { minLength: 1, maxLength: 14 }), (steps) => replay(steps)),
    { numRuns: 60 }
  );
}, 120_000);

test("a thumb clicked in the rail holds the new toast while the pointer stays on the rail", async () => {
  await replay([
    { kind: "railClick", pick: 0 },
    { kind: "wait", ms: DOCK_TUCK_COUNTDOWN_MS + 1000 },
    { kind: "railClick", pick: 1 },
    { kind: "wait", ms: DOCK_TUCK_COUNTDOWN_MS + 1000 }
  ]);
});

test("a snap main opens under a pointer resting on the rail is held too", async () => {
  await replay([
    { kind: "move", to: "rail" },
    { kind: "mainOpen", pick: 0 },
    { kind: "wait", ms: DOCK_TUCK_COUNTDOWN_MS + 1000 }
  ]);
});

test("a blur after a rail click lets the next move on the rail hold the toast again", async () => {
  await replay([
    { kind: "railClick", pick: 0 },
    { kind: "blurThenMove", to: "rail" },
    { kind: "wait", ms: DOCK_TUCK_COUNTDOWN_MS + 1000 }
  ]);
});

test("a new capture taken from a pointer on the rail does not inherit its hold", async () => {
  await replay([
    { kind: "move", to: "rail" },
    { kind: "newCapture" },
    { kind: "wait", ms: DOCK_TUCK_COUNTDOWN_MS + 1000 }
  ]);
});
