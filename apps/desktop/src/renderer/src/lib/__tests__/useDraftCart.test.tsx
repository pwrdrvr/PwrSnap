// Tests for the useDraftCart hook — fetch-once-then-subscribe against
// the `cart:get` command + `events:cart:changed` broadcast. Uses the
// same manual createRoot + act harness as the other renderer tests
// (no @testing-library in this workspace) plus a tiny probe component
// that surfaces the hook's return into the DOM for assertions.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { DraftCartSnapshot } from "@pwrsnap/shared";
import { useDraftCart } from "../useDraftCart";

let container: HTMLDivElement | null = null;
let root: Root | null = null;

// Captured subscribe handlers keyed by channel, so a test can fire a
// broadcast by invoking the registered callback directly.
let subscribers: Map<string, (payload: unknown) => void>;

function makeCart(overrides: Partial<DraftCartSnapshot> = {}): DraftCartSnapshot {
  return {
    sequence: 0,
    name: "Untitled draft",
    captureIds: [],
    createdAt: "2026-05-28T00:00:00.000Z",
    modifiedAt: "2026-05-28T00:00:00.000Z",
    ...overrides
  };
}

function installFakeApi(getResult: unknown): { dispatch: ReturnType<typeof vi.fn> } {
  subscribers = new Map();
  const dispatch = vi.fn(async (name: string) => {
    if (name === "cart:get") return getResult;
    return { ok: true, value: undefined };
  });
  (globalThis as unknown as { window: Window }).window.pwrsnapApi = {
    dispatch,
    on: (channel: string, handler: (payload: unknown) => void) => {
      subscribers.set(channel, handler);
      return () => subscribers.delete(channel);
    },
    startCaptureDrag: () => undefined
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
  return { dispatch };
}

// Probe component: renders the cart name + id list into the DOM so
// tests can read the hook's current value from textContent.
function CartProbe(): ReactElement {
  const { cart, loading } = useDraftCart();
  return createElement(
    "div",
    null,
    createElement("span", { "data-testid": "loading" }, String(loading)),
    createElement("span", { "data-testid": "name" }, cart.name),
    createElement("span", { "data-testid": "ids" }, cart.captureIds.join(","))
  );
}

async function renderProbe(getResult: unknown): Promise<{
  read: (testid: string) => string;
  dispatch: ReturnType<typeof vi.fn>;
}> {
  const { dispatch } = installFakeApi(getResult);
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(createElement(CartProbe));
  });
  await act(async () => {
    await Promise.resolve();
  });
  const read = (testid: string): string =>
    container?.querySelector(`[data-testid="${testid}"]`)?.textContent ?? "";
  return { read, dispatch };
}

beforeEach(() => {
  subscribers = new Map();
});

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
});

describe("useDraftCart", () => {
  test("fetches the cart once on mount via cart:get", async () => {
    const { read, dispatch } = await renderProbe({
      ok: true,
      value: makeCart({ name: "Loaded", captureIds: ["a", "b"] })
    });
    expect(dispatch).toHaveBeenCalledWith("cart:get", {});
    expect(read("name")).toBe("Loaded");
    expect(read("ids")).toBe("a,b");
    expect(read("loading")).toBe("false");
  });

  test("updates live when events:cart:changed fires", async () => {
    const { read } = await renderProbe({
      ok: true,
      value: makeCart({ captureIds: ["a"] })
    });
    expect(read("ids")).toBe("a");

    // Fire a broadcast through the captured subscriber.
    const handler = subscribers.get("events:cart:changed");
    expect(handler).toBeDefined();
    await act(async () => {
      handler!({ cart: makeCart({ sequence: 1, name: "After", captureIds: ["a", "b", "c"] }) });
    });
    expect(read("name")).toBe("After");
    expect(read("ids")).toBe("a,b,c");
  });

  test("ordered membership updates match cart order without refetching the draft", async () => {
    const { read, dispatch } = await renderProbe({ ok: true, value: makeCart({ captureIds: ["a"] }) });
    const handler = subscribers.get("events:cart:changed")!;
    const ids = new Set(["a"]);
    let sequence = 0;
    for (const captureId of ["b", "a", "c", "a", "b"]) {
      if (!ids.delete(captureId)) ids.add(captureId);
      const membership = {
        sequence: ++sequence, captureId, present: ids.has(captureId), count: ids.size, modifiedAt: makeCart().modifiedAt
      };
      await act(async () => {
        handler({ membership });
        handler({ membership });
      });
      expect(read("ids")).toBe([...ids].join(","));
    }
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  test("a full snapshot arriving during hydration wins over the earlier read", async () => {
    let finish!: (result: unknown) => void;
    const { read } = await renderProbe(new Promise((resolve) => { finish = resolve; }));
    const handler = subscribers.get("events:cart:changed")!;
    await act(async () => { handler({ cart: makeCart({ sequence: 1, captureIds: ["new"] }) }); });
    await act(async () => { finish({ ok: true, value: makeCart() }); });
    expect(read("ids")).toBe("new");
    expect(read("loading")).toBe("false");
  });

  test("recovers a missing membership event from a snapshot", async () => {
    const { read, dispatch } = await renderProbe({ ok: true, value: makeCart() });
    dispatch.mockResolvedValueOnce({ ok: true, value: makeCart({ sequence: 1, captureIds: ["a", "b"] }) });
    await act(async () => {
      subscribers.get("events:cart:changed")!({
        membership: { sequence: 1, captureId: "b", present: true, count: 2, modifiedAt: makeCart().modifiedAt }
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(read("ids")).toBe("a,b");
  });

  test("a rejected read releases hydration so the next membership can recover", async () => {
    let fail!: (error: Error) => void;
    const { read, dispatch } = await renderProbe(new Promise((_, reject) => { fail = reject; }));
    await act(async () => { fail(new Error("IPC unavailable")); });
    expect.soft(read("loading")).toBe("false");
    dispatch.mockResolvedValueOnce({ ok: true, value: makeCart({ sequence: 1, captureIds: ["a"] }) });
    await act(async () => {
      subscribers.get("events:cart:changed")!({
        membership: { captureId: "a", present: true, count: 1, modifiedAt: makeCart().modifiedAt, sequence: 1 }
      });
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(read("ids")).toBe("a");
  });

  test.each(["stale", "rejected"])("coalesces changes during a %s hydration read", async (outcome) => {
    let finish!: () => void;
    const initial = new Promise((resolve, reject) => {
      finish = () => outcome === "stale"
        ? resolve({ ok: true, value: makeCart() })
        : reject(new Error("IPC unavailable"));
    });
    const { read, dispatch } = await renderProbe(initial);
    const handler = subscribers.get("events:cart:changed")!;
    const ids = ["a", "b", "c"];
    dispatch.mockResolvedValueOnce({ ok: true, value: makeCart({ sequence: 3, captureIds: ids }) });
    for (const [index, captureId] of ids.entries()) {
      const sequence = index + 1;
      await act(async () => {
        handler({ membership: { captureId, sequence, present: true, count: sequence, modifiedAt: makeCart().modifiedAt } });
      });
    }
    expect(dispatch).toHaveBeenCalledTimes(1);
    await act(async () => { finish(); });
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(read("ids")).toBe("a,b,c");
    expect(read("loading")).toBe("false");
  });

  test("a missed removal and re-add restores order even when the count and timestamp match", async () => {
    const snapshot = (sequence: number, captureIds: string[]) => makeCart({ sequence, captureIds });
    const { read, dispatch } = await renderProbe({ ok: true, value: snapshot(5, ["a", "b"]) });
    const handler = subscribers.get("events:cart:changed")!;
    const event = {
      membership: { captureId: "a", present: true, count: 2, modifiedAt: makeCart().modifiedAt, sequence: 7 }
    };
    dispatch.mockResolvedValueOnce({ ok: true, value: snapshot(7, ["b", "a"]) });
    await act(async () => { handler(event); });
    expect(read("ids")).toBe("b,a");
    await act(async () => { handler(event); });
    await act(async () => { handler({ cart: snapshot(5, ["a", "b"]) }); });
    expect(read("ids")).toBe("b,a");
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  test("ignores malformed broadcast payloads (defensive guard)", async () => {
    const { read } = await renderProbe({
      ok: true,
      value: makeCart({ captureIds: ["a"] })
    });
    const handler = subscribers.get("events:cart:changed")!;
    await act(async () => {
      handler({ notACart: true });
      handler(null);
      handler({ cart: { captureIds: "not an array" } });
    });
    // State unchanged — the guard rejected every malformed payload.
    expect(read("ids")).toBe("a");
  });

  test("tolerates a cart:get stub that returns undefined (test-stub safety)", async () => {
    // Renderer tests that don't mock cart:get would have dispatch
    // resolve to `{ ok: true, value: undefined }`. The hook's shape
    // guard must keep the default empty cart rather than crash.
    const { read } = await renderProbe({ ok: true, value: undefined });
    expect(read("loading")).toBe("false");
    expect(read("ids")).toBe("");
    expect(read("name")).toBe("Untitled draft");
  });

  test("unsubscribes on unmount (no leaked subscriber)", async () => {
    await renderProbe({ ok: true, value: makeCart() });
    expect(subscribers.has("events:cart:changed")).toBe(true);
    await act(async () => {
      root?.unmount();
    });
    expect(subscribers.has("events:cart:changed")).toBe(false);
  });
});
