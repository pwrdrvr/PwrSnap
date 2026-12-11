// The rule: the dock is the newest DOCK_RECENT_LIMIT snaps in the
// Library, newest first. Whether a snap is on it never depends on how its
// toast closed (countdown, Tuck, copy-and-leave, Dismiss, Open, a new
// capture), how fast the model answered, or whether AI is on. Only
// leaving the Library (Trash) takes a snap off.
//
// Real components: FloatOverHost and the toast, with main's state channel
// and command bus faked to answer the way main does (`float-over:tuck`
// comes back as `tucked`, `float-over:dismiss` as `dismiss`,
// `float-over:open` as `show-loaded`). Modeled: captures (main's chrome
// hide, then the new toast), AI run updates arriving at any time, the
// pointer crossing the toast's edge, copy clicks, the toast's buttons,
// clicks on the dock's tabs, and time.
//
// Oracle: every snap captured, minus the ones trashed, newest first and
// cut at the limit, checked every time the window is showing the dock.
// Before the rule changed (the dock was whatever the toasts had handed
// it), this failed at once: capture, Dismiss, capture, wait — the
// dismissed snap was missing from the tabs.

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
import { FloatOverHost } from "../FloatOverHost";
import { DOCK_RECENT_LIMIT, DOCK_VISIBLE_CAP } from "../float-over-dock-model";

type AiStatus = "queued" | "running" | "completed" | "failed";

type Step =
  /** A new capture: chrome hide, selector, then its toast. */
  | { readonly kind: "capture" }
  /** The model reports on one of the snaps taken so far. */
  | { readonly kind: "ai"; readonly pick: number; readonly status: AiStatus }
  | { readonly kind: "pointer"; readonly inside: boolean }
  /** Click the first copy card on the toast. */
  | { readonly kind: "copy" }
  | { readonly kind: "dismiss" }
  | { readonly kind: "tuck" }
  | { readonly kind: "open" }
  | { readonly kind: "trash" }
  /** Click a tab on the dock (opens that snap on the toast). */
  | { readonly kind: "dockTab"; readonly pick: number }
  | { readonly kind: "wait"; readonly ms: number };

const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: fc.constant<Step>({ kind: "capture" }) },
  {
    weight: 3,
    arbitrary: fc.record({
      kind: fc.constant("ai" as const),
      pick: fc.nat(12),
      status: fc.constantFrom<AiStatus>("queued", "running", "completed", "failed")
    })
  },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("pointer" as const), inside: fc.boolean() }) },
  { weight: 2, arbitrary: fc.constant<Step>({ kind: "copy" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "dismiss" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "tuck" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "open" }) },
  { weight: 1, arbitrary: fc.constant<Step>({ kind: "trash" }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant("dockTab" as const), pick: fc.nat(4) }) },
  {
    weight: 4,
    arbitrary: fc.record({
      kind: fc.constant("wait" as const),
      ms: fc.oneof(fc.integer({ min: 1, max: 1500 }), fc.integer({ min: 4000, max: 12_000 }))
    })
  }
);

type Run = { readonly aiEnabled: boolean; readonly steps: readonly Step[] };

const runArb: fc.Arbitrary<Run> = fc.record({
  aiEnabled: fc.boolean(),
  steps: fc.array(stepArb, { minLength: 1, maxLength: 36 })
});

function settingsFor(aiEnabled: boolean): Settings {
  return {
    codex: { mode: "auto", pinnedPath: "", profile: "", captionModel: "" },
    ai: {
      enabled: aiEnabled,
      consentAcceptedAt: "2026-09-01T00:00:00.000Z",
      budgetSafetyDisabledAt: null,
      autoAcceptSuggestions: false,
      defaults: { libraryChat: {}, sizzleChat: {}, enrichment: {} }
    },
    storage: { filenameTimestampZone: "local", capturesLocation: "documents" },
    experimental: { processSplit: true, dpiAwareExport: false, allowRetinaExport: true }
  } as unknown as Settings;
}

const codexSnapshot = {
  candidates: [{ path: "codex", source: "path", version: "1.0.0", available: true }],
  resolvedPath: "codex",
  auth: { status: "authenticated", testedAt: "2026-09-01T00:00:00.000Z", durationMs: 1, detail: "" },
  refreshedAt: "2026-09-01T00:00:00.000Z"
};

function enrichment(captureId: string, status: AiStatus): CaptureEnrichment {
  return {
    captureId,
    latestRunId: `run_${captureId}`,
    status,
    error: status === "failed" ? "the model gave up" : null,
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
  } as CaptureEnrichment;
}

function record(id: string, n: number): CaptureRecord {
  return {
    id,
    kind: "image",
    captured_at: new Date(Date.UTC(2026, 8, 27, 10, 0, n)).toISOString(),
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
    // The tab's title names the snap by its source until the model has.
    source_app_name: id,
    source_window_title: null,
    edits_version: 0,
    has_alpha: false,
    deleted_at: null,
    video: null
  };
}

type Harness = {
  push: (channel: string, payload: unknown) => Promise<void>;
  library: CaptureRecord[];
  enrichments: Map<string, CaptureEnrichment>;
};

function installApi(aiEnabled: boolean): Harness {
  const subscribers = new Map<string, Set<(payload: unknown) => void>>();
  const library: CaptureRecord[] = [];
  const enrichments = new Map<string, CaptureEnrichment>();
  const settings = settingsFor(aiEnabled);
  const deliver = (channel: string, payload: unknown): void => {
    for (const handler of subscribers.get(channel) ?? []) handler(payload);
  };
  // Main answers on the state channel after the command returns.
  const later = (event: unknown): void => {
    setTimeout(() => deliver(EVENT_CHANNELS.floatOverState, event), 0);
  };
  const dispatch = vi.fn(async (name: string, req: Record<string, unknown>) => {
    switch (name) {
      case "float-over:capabilities":
        return { ok: true, value: { dock: true } };
      case "float-over:tuck":
        if (req.markOnly !== true) later({ kind: "tucked", side: "right" });
        return { ok: true, value: { docked: true } };
      case "float-over:dismiss":
        later({ kind: "dismiss" });
        return { ok: true, value: undefined };
      case "float-over:open":
        later({ kind: "show-loaded", captureId: req.captureId });
        return { ok: true, value: undefined };
      case "settings:read":
        return { ok: true, value: settings };
      case "settings:refreshCodexDiscovery":
        return { ok: true, value: codexSnapshot };
      case "capture:presetMetrics":
        return { ok: true, value: { metrics: [] } };
      case "codex:enrichment":
        return { ok: true, value: enrichments.get(req.captureId as string) ?? null };
      case "library:list": {
        const rows = library
          .filter((row) => row.deleted_at === null)
          .sort((a, b) => (a.captured_at < b.captured_at ? 1 : -1));
        return { ok: true, value: { rows, nextCursor: null } };
      }
      case "library:listByIds":
        return {
          ok: true,
          value: {
            rows: library.filter((row) => row.deleted_at === null && (req.ids as string[]).includes(row.id))
          }
        };
      case "library:byId":
        return { ok: true, value: library.find((row) => row.id === req.id) ?? null };
      case "library:delete": {
        // Main soft-deletes, then tells every window what changed.
        const index = library.findIndex((row) => row.id === req.id);
        if (index >= 0) library[index] = { ...library[index]!, deleted_at: "2026-09-27T12:00:00.000Z" };
        setTimeout(() => deliver(EVENT_CHANNELS.capturesChanged, { changedIds: [req.id] }), 0);
        return { ok: true, value: undefined };
      }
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
  return {
    async push(channel, payload) {
      await act(async () => {
        deliver(channel, payload);
      });
      await flush();
    },
    library,
    enrichments
  };
}

async function flush(): Promise<void> {
  await act(async () => {
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
    await vi.advanceTimersByTimeAsync(1);
    for (let i = 0; i < 6; i += 1) await Promise.resolve();
  });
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

/** The snap a dock tab or toast names, read from its title. */
function idIn(text: string | null): string | null {
  return /cap_\d+/.exec(text ?? "")?.[0] ?? null;
}

/** How many times a replay found the dock on screen and checked it. */
let dockChecks = 0;

async function replay({ aiEnabled, steps }: Run): Promise<void> {
  const api = installApi(aiEnabled);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root: Root = createRoot(container);
  let pointerEl: HTMLElement | null = null;
  document.elementFromPoint = () => pointerEl;

  // The oracle: every snap the user has seen, in the order first seen,
  // and the ones the user removed.
  const seen: string[] = [];
  const removed = new Set<string>();
  let onToast: string | null = null;
  let next = 1;

  const toast = (): HTMLElement | null => container.querySelector<HTMLElement>(".fo");
  const dockShown = (): boolean => container.querySelector(".fod") !== null;
  const button = (label: string): HTMLElement | null =>
    container.querySelector<HTMLElement>(`button[aria-label="${label}"]`);
  const enterToast = async (): Promise<void> => {
    const fo = toast();
    if (fo === null || pointerEl === fo) return;
    await act(async () => {
      pointerEl = fo;
      fo.dispatchEvent(new MouseEvent("mouseover", { bubbles: true, relatedTarget: null }));
      fo.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
    });
  };
  /** A click needs the pointer on the toast first. */
  const click = async (el: HTMLElement): Promise<void> => {
    await enterToast();
    await act(async () => {
      el.click();
    });
    await flush();
  };
  const leaveToast = async (): Promise<void> => {
    const from = pointerEl;
    if (from === null) return;
    await act(async () => {
      pointerEl = null;
      if (from.isConnected) from.dispatchEvent(new MouseEvent("mouseout", { bubbles: true, relatedTarget: null }));
    });
  };

  const expectDock = (): void => {
    if (!dockShown()) return;
    dockChecks += 1;
    const expected = seen.filter((id) => !removed.has(id));
    const newestFirst = [...expected].reverse();
    const tabs = Array.from(container.querySelectorAll<HTMLElement>(".fod-tab"), (tab) =>
      idIn(tab.getAttribute("title"))
    );
    const moreLabel = container.querySelector(".fod-more")?.getAttribute("aria-label") ?? "0 more";
    const more = Number.parseInt(moreLabel, 10);
    const recent = newestFirst.slice(0, DOCK_RECENT_LIMIT);
    expect({ tabs, more }, `dock after seeing ${seen.join(",")}; trashed ${[...removed].join(",")}`).toEqual({
      tabs: recent.slice(0, DOCK_VISIBLE_CAP),
      more: Math.max(0, recent.length - DOCK_VISIBLE_CAP)
    });
  };

  try {
    await act(async () => {
      root.render(createElement(FloatOverHost));
    });
    await flush();

    for (const step of steps) {
      switch (step.kind) {
        case "capture": {
          // The chrome hide parks the window; the selection ends with
          // the pointer elsewhere.
          await api.push(EVENT_CHANNELS.floatOverState, { kind: "cancel", chromeHide: true });
          pointerEl = null;
          await api.push(EVENT_CHANNELS.floatOverState, { kind: "show-idle" });
          const id = `cap_${next}`;
          const row = record(id, next);
          next += 1;
          api.library.push(row);
          await api.push(EVENT_CHANNELS.floatOverState, { kind: "show-loaded", captureId: id, record: row });
          if (!seen.includes(id)) seen.push(id);
          onToast = id;
          break;
        }
        case "ai": {
          if (!aiEnabled || seen.length === 0) break;
          const id = seen[step.pick % seen.length]!;
          const update = enrichment(id, step.status);
          api.enrichments.set(id, update);
          await api.push(EVENT_CHANNELS.aiRunUpdated, { enrichment: update });
          break;
        }
        case "pointer": {
          if (step.inside) await enterToast();
          else await leaveToast();
          break;
        }
        case "copy": {
          const card = container.querySelector<HTMLElement>(".fo__copy-btn");
          if (card === null) break;
          await click(card);
          break;
        }
        case "dismiss": {
          const el = button("Dismiss");
          if (el === null || onToast === null) break;
          await click(el);
          await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
          });
          await flush();
          break;
        }
        case "tuck": {
          const el = button("Tuck to the screen edge");
          if (el === null) break;
          await click(el);
          await act(async () => {
            await vi.advanceTimersByTimeAsync(400);
          });
          await flush();
          break;
        }
        case "open": {
          const el = button("Open full size");
          if (el === null || onToast === null) break;
          await click(el);
          await flush();
          break;
        }
        case "trash": {
          const el = button("Move to Trash");
          if (el === null || onToast === null) break;
          await click(el);
          const confirm = button("Confirm: move to Trash");
          if (confirm === null) break;
          await click(confirm);
          removed.add(onToast);
          await flush();
          break;
        }
        case "dockTab": {
          const tabs = Array.from(container.querySelectorAll<HTMLElement>(".fod-tab"));
          const tab = tabs[step.pick % Math.max(1, tabs.length)];
          if (tab === undefined) break;
          const id = idIn(tab.getAttribute("title"));
          await act(async () => {
            tab.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0, screenX: 5, screenY: 5 }));
            tab.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0, screenX: 5, screenY: 5 }));
          });
          await flush();
          await flush();
          onToast = id;
          pointerEl = null;
          break;
        }
        case "wait": {
          await act(async () => {
            await vi.advanceTimersByTimeAsync(step.ms);
          });
          await flush();
          break;
        }
      }
      // Whatever closed the toast, its snap is no longer on it.
      if (toast() === null) onToast = null;
      expectDock();
    }
  } finally {
    await act(async () => root.unmount());
    container.remove();
    delete (document as { elementFromPoint?: unknown }).elementFromPoint;
  }
}

test("a snap is on the dock unless the user removed it, whatever the AI did", async () => {
  await fc.assert(fc.asyncProperty(runArb, (run) => replay(run)), { numRuns: Number(process.env.DOCK_RUNS ?? 60) });
}, 240_000);

test("a dismissed snap stays on the dock (the check runs)", async () => {
  dockChecks = 0;
  await replay({
    aiEnabled: true,
    steps: [{ kind: "capture" }, { kind: "dismiss" }, { kind: "capture" }, { kind: "wait", ms: 12_000 }]
  });
  expect(dockChecks).toBeGreaterThan(0);
});

test("past the limit, the oldest snaps fall off the dock", async () => {
  dockChecks = 0;
  const steps: Step[] = [];
  for (let i = 0; i < DOCK_RECENT_LIMIT + 4; i += 1) steps.push({ kind: "capture" }, { kind: "dismiss" });
  steps.push({ kind: "wait", ms: 12_000 });
  await replay({ aiEnabled: false, steps });
  expect(dockChecks).toBeGreaterThan(0);
});

test("a snap whose countdown ran out is on the dock (the check runs)", async () => {
  dockChecks = 0;
  await replay({ aiEnabled: false, steps: [{ kind: "capture" }, { kind: "wait", ms: 12_000 }] });
  expect(dockChecks).toBeGreaterThan(0);
});
