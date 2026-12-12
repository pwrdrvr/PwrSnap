import { act, createElement, type ComponentType } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { PwrSnapError } from "@pwrsnap/shared";
import type { UseLibraryResult } from "../useLibrary";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => {
    resolve = accept;
  });
  return { promise, resolve };
}

const emptyHead = {
  rows: [],
  nextCursor: null,
  appStats: [],
  totalLive: 0,
  kindStats: [],
  trashTotal: 0
};

const listError: PwrSnapError = {
  kind: "library",
  code: "list_failed",
  message: "database read failed"
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(async () => {
  if (root !== null) {
    await act(async () => root?.unmount());
  }
  root = null;
  container?.remove();
  container = null;
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.resetModules();
});

describe("useLibrary refresh contract", () => {
  test("reports Result failure and makes a caller during an in-flight read await the queued read", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    const first = deferred<{ ok: true; value: typeof emptyHead }>();
    const second = deferred<{ ok: false; error: PwrSnapError }>();
    const dispatch = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => second.promise);
    window.pwrsnapApi = {
      dispatch,
      on: vi.fn(() => () => undefined)
    } as unknown as NonNullable<Window["pwrsnapApi"]>;

    const { useLibrary } = await import("../useLibrary");
    let latest: UseLibraryResult | null = null;
    const Probe: ComponentType = () => {
      latest = useLibrary();
      return null;
    };

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root?.render(createElement(Probe));
      await Promise.resolve();
    });
    expect(dispatch).toHaveBeenCalledTimes(1);

    const requestedRefresh = latest!.refresh();
    let refreshSettled = false;
    void requestedRefresh.then(() => {
      refreshSettled = true;
    });

    await act(async () => {
      first.resolve({ ok: true, value: emptyHead });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(refreshSettled).toBe(false);

    let refreshResult!: Awaited<typeof requestedRefresh>;
    await act(async () => {
      second.resolve({ ok: false, error: listError });
      refreshResult = await requestedRefresh;
      await Promise.resolve();
    });

    expect(refreshResult).toEqual({ ok: false, error: listError });
    expect(latest!.error).toBe("database read failed");

    dispatch.mockResolvedValueOnce({
      ok: true,
      value: { ...emptyHead, totalLive: 3, trashTotal: 2 }
    });
    let successfulRefresh!: Awaited<ReturnType<UseLibraryResult["refresh"]>>;
    await act(async () => {
      successfulRefresh = await latest!.refresh();
      await Promise.resolve();
    });
    expect(successfulRefresh).toEqual({
      ok: true,
      value: { totalLive: 3, trashTotal: 2 }
    });
    expect(latest!.totalLive).toBe(3);
    expect(latest!.trashTotal).toBe(2);
  });
});

async function pagedLibrary() {
  vi.useFakeTimers();
  const records = Array.from({ length: 201 }, (_, index) => ({
    id: String(index),
    captured_at: new Date(1_750_000_000_000 - index).toISOString()
  }));
  const requests: Array<{
    offset: number;
    answer: (error?: PwrSnapError) => void;
  }> = [];
  const dispatch = (name: string, req: { cursor?: { id: string }; limit: number }) => {
    expect(name).toBe("library:list");
    const offset = req.cursor ? Number(req.cursor.id) + 1 : 0;
    const rows = records.slice(offset, offset + req.limit);
    const last = rows.at(-1);
    const nextCursor = rows.length === req.limit && last
      ? { id: last.id, capturedAt: last.captured_at }
      : null;
    return new Promise((resolve) => {
      requests.push({
        offset,
        answer: (error) => resolve(error
          ? { ok: false, error }
          : { ok: true, value: { rows, nextCursor, totalLive: records.length } })
      });
    });
  };
  window.pwrsnapApi = { dispatch, on: () => () => undefined } as unknown as NonNullable<Window["pwrsnapApi"]>;
  const { useLibrary } = await import("../useLibrary");
  let latest!: UseLibraryResult;
  function Probe() {
    latest = useLibrary();
    return null;
  }
  root = createRoot(document.createElement("div"));
  await act(async () => { root?.render(createElement(Probe)); });
  const answer = async (index: number, error?: PwrSnapError) => {
    await act(async () => { requests[index]!.answer(error); });
  };
  const more = async () => { await act(async () => { void latest.loadMore(); }); };
  const refresh = async () => { await act(async () => { void latest.refresh(); }); };
  await answer(0);
  return { records, requests, current: () => latest, answer, more, refresh };
}

test.each(["page first", "head first", "stale error"])(
  "refresh and paging always leave a contiguous prefix (%s)",
  async (order) => {
    const p = await pagedLibrary();
    await p.more();
    await p.answer(1);
    await p.refresh();
    await p.more();
    expect(p.requests.map((r) => r.offset)).toEqual([0, 100, 0, 200]);
    if (order === "page first") await p.answer(3);
    await p.answer(2);
    if (order !== "page first") await p.answer(3, order === "stale error" ? listError : undefined);
    expect(p.current().rows.map((r) => r.id)).toEqual(p.records.slice(0, 100).map((r) => r.id));
    expect(p.current().error).toBeNull();
    expect(p.current().hasMore).toBe(true);
    await p.more();
    expect(p.requests[4]?.offset).toBe(100);
    await p.answer(4);
  }
);

test("a failing cursor stays paused until a successful head refresh", async () => {
  const p = await pagedLibrary();
  await p.more();
  await p.answer(1, listError);
  expect(p.current().isLoadingMore).toBe(false);
  expect(p.current().error).toBe(listError.message);
  for (let i = 0; i < 4; i++) await p.more();
  expect(p.requests.map((r) => r.offset)).toEqual([0, 100]);
  await p.refresh();
  await p.answer(2);
  await p.more();
  await p.answer(3);
  expect(p.current().error).toBeNull();
  expect(p.current().rows).toHaveLength(200);
});
