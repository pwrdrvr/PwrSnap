// Grid tile affordances — the capture-tile context menu and the
// cart "selection mode" flag.
//
// Both exist because the tile's own controls are small and
// hover-gated: the context menu is the second door to every tile
// action, and selection mode is what makes the cart checkbox visible
// at rest once the user has collected anything.
//
// The load-bearing assertion is that the menu does NOT introduce a
// parallel copy path — its Low/Med/High rows must dispatch
// `clipboard:copy` (image BYTES via `copyImagePreset`), the same thing
// the DetailRail cards, the tray, the float-over and ⌘1/2/3 put on the
// clipboard. PR #232 drifted two surfaces onto `clipboard:copy-file`
// exactly by hand-rolling per-surface dispatch calls.

import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  CaptureDuplicateJob,
  CaptureEditSummary,
  CaptureRecord,
  DraftCart,
  Settings,
  StorageSnapshot
} from "@pwrsnap/shared";
import { EVENT_CHANNELS, emptyCaptureEditSummary } from "@pwrsnap/shared";

const dispatchMock = vi.fn();
const subscribeMock = vi.fn((_channel: string, _handler: (payload: unknown) => void) => {
  return () => undefined;
});

vi.mock("../../../lib/pwrsnap", () => ({
  cacheUrl: (id: string) => `pwrsnap-cache://${id}`,
  captureSrcUrl: (id: string) => `pwrsnap-capture://${id}`,
  dispatch: (...args: unknown[]) => dispatchMock(...args),
  perfMark: vi.fn(),
  sizzleOutputUrl: (id: string) => `pwrsnap-sizzle://${id}`,
  subscribe: (...args: unknown[]) =>
    subscribeMock(args[0] as string, args[1] as (payload: unknown) => void)
}));

vi.mock("@tanstack/react-virtual", () => ({
  defaultRangeExtractor: (range: { startIndex: number; endIndex: number }) =>
    Array.from(
      { length: Math.max(0, range.endIndex - range.startIndex + 1) },
      (_, i) => range.startIndex + i
    ),
  useVirtualizer: (options: { count: number }) => ({
    getTotalSize: () => options.count * 120,
    getVirtualItems: () =>
      Array.from({ length: options.count }, (_, index) => ({
        index,
        key: index,
        start: index * 120
      })),
    measureElement: vi.fn(),
    shouldAdjustScrollPositionOnItemSizeChange: () => false
  })
}));

vi.mock("../../editor/useEditorToolState", () => ({
  useEditorToolState: () => ({
    activeTool: "pointer",
    activeStyle: { tool: "pointer" },
    setActiveTool: vi.fn(),
    isSingleShot: false,
    onAnnotationPlaced: vi.fn(),
    updateActiveStyle: vi.fn()
  })
}));

vi.mock("../Stage", () => ({
  Stage: ({ record }: { record: CaptureRecord }): ReactElement => (
    <div data-testid="library-stage" data-capture-id={record.id} />
  )
}));

vi.mock("../DetailRail", () => ({
  DetailRail: ({ record }: { record: CaptureRecord | null }): ReactElement | null =>
    record === null ? null : <aside data-testid="detail-rail" data-capture-id={record.id} />
}));

import { CartProvider } from "../CartContext";
import { Library } from "../Library";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
  if (typeof (globalThis as unknown as { ResizeObserver?: unknown }).ResizeObserver !== "function") {
    (globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = class {
      observe(): void {
        /* no-op */
      }
      unobserve(): void {
        /* no-op */
      }
      disconnect(): void {
        /* no-op */
      }
    };
  }
  Element.prototype.scrollIntoView = vi.fn();
  // jsdom doesn't implement rAF-driven focus scheduling deterministically
  // under fake timers; the menu focuses itself on the next frame.
  if (typeof globalThis.requestAnimationFrame !== "function") {
    (globalThis as unknown as { requestAnimationFrame: unknown }).requestAnimationFrame = (
      cb: FrameRequestCallback
    ) => setTimeout(() => cb(0), 0) as unknown as number;
  }
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

const imageRecord: CaptureRecord = {
  id: "cap_image",
  kind: "image",
  captured_at: "2026-05-15T18:24:00.000Z",
  legacy_src_path: "/tmp/cap_image.png",
  bundle_path: null,
  flat_png_path: null,
  bundle_modified_at: null,
  bundle_format_version: 2,
  bundle_edits_version: 0,
  width_px: 1200,
  height_px: 800,
  device_pixel_ratio: 2,
  byte_size: 100_000,
  sha256: "sha_cap_image",
  source_app_bundle_id: "com.example.app",
  source_app_name: "Example",
  source_window_title: null,
  edits_version: 0,
  has_alpha: false,
  deleted_at: null
};

const settings = {
  // `satisfies` so a new `Settings["hotkeys"]` field is a compile error
  // here rather than reaching the renderer as `undefined` — the outer
  // object is a deliberate partial behind the cast below, but this block
  // is read key-by-key by useHotkeys.
  hotkeys: {
    quickCapture: "",
    region: "",
    window: "",
    fullScreen: "",
    allScreens: "",
    timed: "",
    videoCapture: "",
    reshowFloatOver: "",
    openLibrary: ""
  } satisfies Settings["hotkeys"],
  ai: {
    enabled: false,
    consentAcceptedAt: null,
    defaults: { enrichment: {} }
  },
  library: {
    // The menu's Move to Trash row must honor this the same way the
    // tile's DeleteConfirm popover does.
    confirmBeforeTrash: true,
    detailRail: {
      pinned: true,
      lastSelectedTab: "info"
    }
  }
} as unknown as Settings;

function ok<T>(value: T) {
  return { ok: true as const, value };
}

const emptyCart: DraftCart = {
  name: "Untitled draft",
  captureIds: [],
  createdAt: "2026-05-15T18:00:00.000Z",
  modifiedAt: "2026-05-15T18:00:00.000Z"
};

/** Cart the mocked `cart:get` resolves with. Mutated per-test so a
 *  suite can boot the Library straight into selection mode. */
let cartState: DraftCart = emptyCart;

/** jsdom's window.confirm is a "not implemented" stub, so the menu's
 *  destructive rows need it mocked. Defaults to "yes". */
const confirmMock = vi.fn(() => true);

/** What the mocked `capture:saveAs` resolves with. Defaults to the
 *  CANCELLED shape (`ok({ path: null })`) — the handler distinguishes a
 *  dismissed save sheet from a real failure, and only the latter should
 *  reach the user. */
let editSummaryResult: CaptureEditSummary = emptyCaptureEditSummary();
let saveAsResult: { ok: true; value: { path: string | null } } | { ok: false; error: unknown } = {
  ok: true,
  value: { path: null }
};

beforeEach(() => {
  window.pwrsnapApi = {
    platform: "darwin"
  } as unknown as NonNullable<Window["pwrsnapApi"]>;
  cartState = emptyCart;
  saveAsResult = { ok: true, value: { path: null } };
  editSummaryResult = emptyCaptureEditSummary();
  confirmMock.mockReset();
  confirmMock.mockReturnValue(true);
  vi.stubGlobal("confirm", confirmMock);
  dispatchMock.mockImplementation(async (name: string) => {
    if (name === "library:list") {
      return ok({
        rows: [imageRecord],
        nextCursor: null,
        appStats: [],
        totalLive: 1
      });
    }
    if (name === "settings:read") return ok(settings);
    if (name === "settings:refreshCodexDiscovery") {
      return ok({ resolvedPath: null, auth: null, candidates: [] });
    }
    if (name === "storage:summary") {
      return ok({
        capturedAt: "2026-05-15T18:24:00.000Z",
        sourceCaptures: { bytes: imageRecord.byte_size, captureCount: 1 }
      });
    }
    if (name === "sizzle:list") return ok({ projects: [] });
    if (name === "app:version") return ok({ version: "0.0.0-test" });
    if (name === "cart:get" || name === "cart:toggle") return ok({ ...cartState, sequence: 0 });
    if (name === "capture:saveAs") return saveAsResult;
    if (name === "capture:editSummary") return ok(editSummaryResult);
    if (name === "capture:duplicate") {
      return ok({
        record: {
          ...imageRecord,
          id: "cap_copy",
          family_id: "cap_image",
          duplicated_from: "cap_image"
        }
      });
    }
    if (name === "library:families") return ok({ families: [] });
    return ok(undefined);
  });
  subscribeMock.mockClear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root !== null) {
    act(() => root?.unmount());
  }
  root = null;
  container?.remove();
  container = null;
  dispatchMock.mockReset();
  vi.unstubAllGlobals();
});

async function renderLibrary(): Promise<void> {
  await act(async () => {
    root?.render(createElement(CartProvider, null, createElement(Library)));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function cellEl(): HTMLElement | null {
  return container?.querySelector<HTMLElement>('[data-cell-id="cap_image"]') ?? null;
}

async function openMenu(): Promise<HTMLElement> {
  await act(async () => {
    cellEl()?.dispatchEvent(
      new MouseEvent("contextmenu", {
        bubbles: true,
        cancelable: true,
        clientX: 100,
        clientY: 120
      })
    );
    // The menu waits for the edit summary (one dispatch) before drawing.
    for (let i = 0; i < 4; i += 1) await Promise.resolve();
  });
  const menu = container?.querySelector<HTMLElement>('[role="menu"]');
  expect(menu).not.toBeNull();
  return menu as HTMLElement;
}

function rowByLabel(menu: HTMLElement, label: string): HTMLElement {
  const row = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).find(
    (el) => el.textContent?.trim() === label
  );
  expect(row, `context menu row "${label}"`).not.toBeUndefined();
  return row as HTMLElement;
}

describe("capture tile context menu", () => {
  test("right-click on a capture tile opens the menu with every tile action", async () => {
    await renderLibrary();
    const menu = await openMenu();

    const labels = Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) =>
      el.textContent?.trim()
    );
    expect(labels).toEqual([
      "Edit",
      "Edit a Copy",
      "Duplicate",
      "Copy Low",
      "Copy Med",
      "Copy High",
      "Save File…",
      "Reveal in Finder",
      "Add to Cart",
      "Move to Trash"
    ]);
  });

  test("Copy Med dispatches clipboard:copy (image bytes), never clipboard:copy-file", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Copy Med").click();
      await Promise.resolve();
    });

    expect(dispatchMock).toHaveBeenCalledWith("clipboard:copy", {
      captureId: "cap_image",
      preset: "med"
    });
    expect(dispatchMock.mock.calls.some(([name]) => name === "clipboard:copy-file")).toBe(
      false
    );
  });

  test("Save File… dispatches capture:saveAs at the High preset", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Save File…").click();
      await Promise.resolve();
    });

    expect(dispatchMock).toHaveBeenCalledWith("capture:saveAs", {
      captureId: "cap_image",
      preset: "high"
    });
  });

  test("a failed Save File… surfaces the error instead of failing silently", async () => {
    saveAsResult = {
      ok: false,
      error: { kind: "io", code: "write_failed", message: "disk is full" }
    };
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Save File…").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    // Action errors portal into the app toast stack so they stay visible
    // above Focus/Reel as well as Grid. This isolated harness has no stack,
    // so Library falls back to document.body.
    const alert = document.querySelector('[role="alert"].psl__error');
    expect(alert?.textContent).toContain("disk is full");
  });

  test("a cancelled Save File… stays silent", async () => {
    // The handler reports a dismissed save sheet as `ok({ path: null })`,
    // NOT as an error — cancelling must not raise a banner.
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Save File…").click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container?.querySelector('[role="alert"].psl__error')).toBeNull();
  });

  test("Reveal in Finder dispatches capture:reveal", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Reveal in Finder").click();
      await Promise.resolve();
    });

    expect(dispatchMock).toHaveBeenCalledWith("capture:reveal", { captureId: "cap_image" });
  });

  test("Add to Cart dispatches cart:toggle — the same verb the tile checkbox uses", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Add to Cart").click();
      await Promise.resolve();
    });

    expect(dispatchMock).toHaveBeenCalledWith("cart:toggle", { captureId: "cap_image" });
  });

  test("the cart row reads Remove from Cart when the capture is already collected", async () => {
    cartState = { ...emptyCart, captureIds: ["cap_image"] };
    await renderLibrary();
    const menu = await openMenu();

    expect(
      Array.from(menu.querySelectorAll('[role="menuitem"]')).map((el) => el.textContent?.trim())
    ).toContain("Remove from Cart");
  });

  test("Edit opens the editor — the same intent as the hover Edit CTA", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Edit").click();
      await Promise.resolve();
    });

    expect(container?.querySelector('[data-testid="library-stage"]')).not.toBeNull();
  });

  test("Move to Trash confirms first, then dispatches library:delete", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Move to Trash").click();
      await Promise.resolve();
    });

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock).toHaveBeenCalledWith("library:delete", { id: "cap_image" });
  });

  test("declining the Move to Trash confirm leaves the capture alone", async () => {
    // The menu is a second door to soft-delete, so it must honor
    // `library.confirmBeforeTrash` exactly like the tile's DeleteConfirm
    // popover does — otherwise the menu is a confirm-free bypass.
    confirmMock.mockReturnValue(false);
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Move to Trash").click();
      await Promise.resolve();
    });

    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(dispatchMock.mock.calls.some(([name]) => name === "library:delete")).toBe(false);
  });

  test("picking a row closes the menu", async () => {
    await renderLibrary();
    const menu = await openMenu();

    await act(async () => {
      rowByLabel(menu, "Reveal in Finder").click();
      await Promise.resolve();
    });

    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  test("Escape closes the menu", async () => {
    await renderLibrary();
    await openMenu();

    await act(async () => {
      document.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });

    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  test("scrolling the grid closes the menu", async () => {
    // `.psl__context-menu` is position:fixed at the right-click point, so
    // it does not travel with its tile. Left open across a scroll it ends
    // up hovering a DIFFERENT capture while its rows still act on the
    // original one — and in Trash view one of those rows is the
    // irreversible "Delete Permanently". Scroll events don't bubble, so
    // the listener has to be capture-phase on window.
    await renderLibrary();
    await openMenu();

    const scroller = container?.querySelector<HTMLElement>(".psl__grid-wrap") ?? container;
    await act(async () => {
      (scroller ?? document).dispatchEvent(new Event("scroll", { bubbles: false }));
      await Promise.resolve();
    });

    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });
});

// Keyboard. Before: the menu focused its own root, every row was a Tab stop
// (Tab walked the rows and then out of the menu, leaving it open), no arrow
// key did anything, and Escape dropped focus to <body>.
describe("capture tile context menu — duplicate", () => {
  const withEdits: CaptureEditSummary = {
    ...emptyCaptureEditSummary(),
    hasEdits: true,
    cropped: true,
    arrows: 2
  };

  function submenuOf(menu: HTMLElement): HTMLElement | null {
    return menu.querySelector<HTMLElement>(".psl__context-menu--sub");
  }

  test("families are re-read on families-changed only, never on an edit's captures-changed", async () => {
    await renderLibrary();
    const handlersFor = (channel: string): Array<(payload: unknown) => void> =>
      subscribeMock.mock.calls
        .filter(([name]) => name === channel)
        .map(([, handler]) => handler);
    const familiesReads = (): number =>
      dispatchMock.mock.calls.filter(([name]) => name === "library:families").length;
    const before = familiesReads();

    await act(async () => {
      for (let edit = 0; edit < 10; edit += 1) {
        for (const handler of handlersFor(EVENT_CHANNELS.capturesChanged)) {
          handler({ changedIds: ["cap_image"] });
        }
      }
      await Promise.resolve();
    });
    expect(familiesReads()).toBe(before);

    await act(async () => {
      for (const handler of handlersFor(EVENT_CHANNELS.familiesChanged)) {
        handler({ familyIds: ["fam_cereal"] });
      }
      await Promise.resolve();
    });
    expect(familiesReads()).toBe(before + 1);
  });

  test("a snap with no edits duplicates straight away, keeping the selection", async () => {
    await renderLibrary();
    const menu = await openMenu();
    const row = rowByLabel(menu, "Duplicate");
    expect(row.getAttribute("aria-haspopup")).toBeNull();
    await act(async () => {
      row.click();
      await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("capture:duplicate", {
      captureId: "cap_image",
      withEdits: true
    });
    expect(dispatchMock.mock.calls.some(([name]) => name === "editor:open")).toBe(false);
    // No choice was offered, so nothing is remembered.
    expect(dispatchMock.mock.calls.some(([name]) => name === "settings:write")).toBe(false);
  });

  test("a snap with edits asks, names the edits, and remembers the answer", async () => {
    editSummaryResult = withEdits;
    await renderLibrary();
    const menu = await openMenu();
    const duplicate = Array.from(
      menu.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')
    ).find((el) => el.textContent?.includes("Duplicate") && !el.textContent.includes("Copy"));
    expect(duplicate).toBeDefined();
    await act(async () => {
      duplicate!.click();
      await Promise.resolve();
    });
    const sub = submenuOf(menu);
    expect(sub).not.toBeNull();
    const choices = Array.from(sub!.querySelectorAll<HTMLElement>('[role="menuitem"]'));
    expect(choices.map((el) => el.querySelector("span")?.textContent)).toEqual([
      "With Edits",
      "Base Image Only"
    ]);
    expect(sub!.querySelector(".psl__context-menu-hint")?.textContent).toBe("crop · 2 arrows");

    await act(async () => {
      choices[1]!.click();
      await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("capture:duplicate", {
      captureId: "cap_image",
      withEdits: false
    });
    expect(dispatchMock).toHaveBeenCalledWith("settings:write", {
      library: { duplicateWithEdits: { image: false } }
    });
    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  test("Edit a Copy opens the copy, not the original", async () => {
    await renderLibrary();
    const menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Edit a Copy").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("editor:open", { captureId: "cap_copy" });
  });

  test("ArrowRight opens the submenu on its first row; ArrowLeft backs out to the row", async () => {
    editSummaryResult = withEdits;
    await renderLibrary();
    const menu = await openMenu();
    const trigger = Array.from(menu.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]'))[0]!;
    trigger.focus();
    const press = async (key: string): Promise<void> => {
      const target = document.activeElement as HTMLElement;
      await act(async () => {
        target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
    };
    await press("ArrowRight");
    const sub = submenuOf(menu);
    expect(sub).not.toBeNull();
    expect(document.activeElement?.closest(".psl__context-menu--sub")).toBe(sub);
    // The parent's arrows do not walk into the submenu's rows.
    await press("ArrowDown");
    expect(document.activeElement?.closest(".psl__context-menu--sub")).toBe(sub);
    await press("ArrowLeft");
    expect(submenuOf(menu)).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(container?.querySelector('[role="menu"]')).not.toBeNull();
  });

  test("the pointer can cross the menu's padding to the submenu; resting on another row closes it", async () => {
    editSummaryResult = withEdits;
    await renderLibrary();
    const menu = await openMenu();
    const duplicate = Array.from(
      menu.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')
    ).find((el) => el.textContent?.includes("Duplicate") && !el.textContent.includes("Copy"))!;
    const over = async (target: Element): Promise<void> => {
      await act(async () => {
        target.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
        await Promise.resolve();
      });
    };
    // Hover and click share one open path (see ContextSubmenuRow).
    await act(async () => {
      duplicate.click();
      await Promise.resolve();
    });
    const sub = submenuOf(menu);
    expect(sub).not.toBeNull();

    // The strip between the row and the submenu is the menu root's padding.
    await over(menu);
    await over(sub!.querySelector('[role="menuitem"]')!);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(submenuOf(menu)).toBe(sub);

    // A path that clips the next row on its way over keeps it open...
    await over(rowByLabel(menu, "Copy Low"));
    await over(sub!.querySelector('[role="menuitem"]')!);
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(submenuOf(menu)).toBe(sub);

    // ...but resting on another row closes it.
    await over(rowByLabel(menu, "Copy Low"));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    expect(submenuOf(menu)).toBeNull();
  });

  test("hover opens the submenu without taking focus into it; a click keeps it open; a key off the row closes it", async () => {
    editSummaryResult = withEdits;
    await renderLibrary();
    const menu = await openMenu();
    const duplicate = Array.from(
      menu.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]')
    ).find((el) => el.textContent?.includes("Duplicate") && !el.textContent.includes("Copy"))!;
    await act(async () => {
      duplicate.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
      duplicate.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
      duplicate.dispatchEvent(new MouseEvent("mouseenter"));
      await Promise.resolve();
    });
    const sub = submenuOf(menu);
    expect(sub).not.toBeNull();
    // The row the pointer is on keeps focus; nothing in the submenu is lit.
    expect(document.activeElement).toBe(duplicate);

    // A pointer click on the open row used to toggle the submenu shut.
    await act(async () => {
      duplicate.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
      await Promise.resolve();
    });
    expect(submenuOf(menu)).toBe(sub);

    await act(async () => {
      duplicate.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(document.activeElement).toBe(rowByLabel(menu, "Copy Low"));
    expect(submenuOf(menu)).toBeNull();
  });

  test("ArrowRight on a row whose submenu the pointer opened enters it rather than closing it", async () => {
    editSummaryResult = withEdits;
    await renderLibrary();
    const menu = await openMenu();
    const trigger = Array.from(menu.querySelectorAll<HTMLElement>('[aria-haspopup="menu"]'))[0]!;
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    const sub = submenuOf(menu);
    expect(sub).not.toBeNull();
    trigger.focus();
    await act(async () => {
      trigger.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(submenuOf(menu)).toBe(sub);
    expect(document.activeElement?.closest(".psl__context-menu--sub")).toBe(sub);
  });
});

describe("background video duplicate progress", () => {
  // A recording main could not clone comes back as a job; the copy has no
  // tile until it is whole, so progress shows on the SOURCE tile and in a
  // toast with Cancel, and the source refuses a second copy meanwhile.
  // (The source here is the suite's image tile: the progress UI keys on
  // the source id, not the kind.)
  const copying = (bytesCopied: number, state: CaptureDuplicateJob["state"] = "copying") =>
    ({
      jobId: "job_granola",
      sourceId: "cap_image",
      captureId: "cap_copy_pending",
      withEdits: true,
      state,
      bytesCopied,
      totalBytes: 2_000_000,
      error: state === "failed" ? "The original recording was deleted while it was being copied." : null
    }) satisfies CaptureDuplicateJob;

  function emitJob(job: CaptureDuplicateJob): void {
    for (const [channel, handler] of subscribeMock.mock.calls) {
      if (channel === EVENT_CHANNELS.captureDuplicateJob) handler({ job });
    }
  }

  function toast(): HTMLElement | null {
    return document.querySelector<HTMLElement>(".ps-duplicate-progress");
  }

  function tileBar(): HTMLElement | null {
    return cellEl()?.querySelector<HTMLElement>(".psl__tile-duplicate-progress") ?? null;
  }

  function duplicateCalls(): number {
    return dispatchMock.mock.calls.filter(([name]) => name === "capture:duplicate").length;
  }

  beforeEach(() => {
    const base = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation(async (name: string, req: unknown) => {
      if (name === "capture:duplicate") return ok({ record: null, job: copying(0) });
      if (name === "capture:duplicateJobs") return ok({ jobs: [] });
      if (name === "capture:cancelDuplicate") return ok({ cancelled: true });
      return base(name, req);
    });
  });

  test("progress shows on the source tile and in a toast, then clears when the copy ends", async () => {
    await renderLibrary();
    expect(toast()).toBeNull();
    expect(tileBar()).toBeNull();

    const menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Duplicate").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(toast()?.textContent).toContain("Copying recording");
    expect(tileBar()?.getAttribute("aria-valuenow")).toBe("0");

    await act(async () => {
      emitJob(copying(1_000_000));
    });
    expect(toast()?.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow")).toBe("50");
    expect(toast()?.textContent).toContain("977 KB of 1.9 MB");
    expect(tileBar()?.getAttribute("aria-valuenow")).toBe("50");

    await act(async () => {
      emitJob(copying(2_000_000, "done"));
    });
    expect(toast()).toBeNull();
    expect(tileBar()).toBeNull();
  });

  test("a second Duplicate of the same source is refused while its copy runs", async () => {
    await renderLibrary();
    let menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Duplicate").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(duplicateCalls()).toBe(1);

    menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Duplicate").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(duplicateCalls()).toBe(1);
    expect(document.querySelector(".psl__action-error-message")?.textContent).toContain(
      "already copying this recording"
    );
  });

  test("Cancel asks main to stop the copy; the cancelled event clears it", async () => {
    await renderLibrary();
    const menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Duplicate").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    const cancel = Array.from(toast()!.querySelectorAll("button")).find(
      (button) => button.textContent === "Cancel"
    );
    await act(async () => {
      cancel!.click();
      await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("capture:cancelDuplicate", { jobId: "job_granola" });
    // Still copying until main says otherwise.
    expect(toast()).not.toBeNull();

    await act(async () => {
      emitJob(copying(400_000, "cancelled"));
    });
    expect(toast()).toBeNull();
    expect(tileBar()).toBeNull();
    // A cancel is not an error.
    expect(document.querySelector(".psl__action-error")).toBeNull();
  });

  test("a copy already running when the Library mounts shows; a failure is reported", async () => {
    const base = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation(async (name: string, req: unknown) => {
      if (name === "capture:duplicateJobs") return ok({ jobs: [copying(500_000)] });
      return base(name, req);
    });
    await renderLibrary();
    expect(tileBar()?.getAttribute("aria-valuenow")).toBe("25");

    await act(async () => {
      emitJob(copying(500_000, "failed"));
    });
    expect(toast()).toBeNull();
    expect(document.querySelector(".psl__action-error-message")?.textContent).toContain(
      "deleted while it was being copied"
    );
  });

  test("Edit a Copy opens the copy when its background copy finishes, not before", async () => {
    await renderLibrary();
    const menu = await openMenu();
    await act(async () => {
      rowByLabel(menu, "Edit a Copy").click();
      for (let i = 0; i < 4; i += 1) await Promise.resolve();
    });
    expect(dispatchMock.mock.calls.some(([name]) => name === "editor:open")).toBe(false);

    await act(async () => {
      emitJob(copying(2_000_000, "done"));
      await Promise.resolve();
    });
    expect(dispatchMock).toHaveBeenCalledWith("editor:open", { captureId: "cap_copy_pending" });
  });
});

describe("capture tile context menu — keyboard", () => {
  async function press(key: string): Promise<KeyboardEvent> {
    const target = (document.activeElement as HTMLElement | null) ?? document.body;
    const e = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    await act(async () => {
      target.dispatchEvent(e);
      await Promise.resolve();
    });
    return e;
  }

  function railState(): string | null {
    return container?.querySelector<HTMLElement>(".psl")?.getAttribute("data-right") ?? null;
  }

  test("focus lands on the first row, the menu is one Tab stop, and the arrows walk it", async () => {
    await renderLibrary();
    const menu = await openMenu();
    expect(document.activeElement).toBe(rowByLabel(menu, "Edit"));
    const stops = Array.from(menu.querySelectorAll<HTMLElement>('[role="menuitem"]')).filter(
      (el) => el.tabIndex === 0
    );
    expect(stops).toHaveLength(1);
    await press("ArrowDown");
    expect(document.activeElement).toBe(rowByLabel(menu, "Edit a Copy"));
    await press("End");
    expect(document.activeElement).toBe(rowByLabel(menu, "Move to Trash"));
    await press("Home");
    expect(document.activeElement).toBe(rowByLabel(menu, "Edit"));
    await press("ArrowUp");
    expect(document.activeElement).toBe(rowByLabel(menu, "Move to Trash"));
  });

  test("Tab closes the menu", async () => {
    await renderLibrary();
    await openMenu();
    await press("Tab");
    expect(container?.querySelector('[role="menu"]')).toBeNull();
  });

  test("Escape from a row closes the menu and does not also collapse the pinned rail", async () => {
    await renderLibrary();
    expect(railState()).toBe("pinned");
    await openMenu();
    const e = await press("Escape");
    expect(container?.querySelector('[role="menu"]')).toBeNull();
    expect(e.defaultPrevented).toBe(true);
    expect(railState()).toBe("pinned");
  });
});

// The storage popover in the status bar. Before: its window Escape listener
// closed it and let the Library's own Escape run too, so one press closed
// the popover AND collapsed the pinned inspector rail (in Focus it left
// Focus). And focus dropped to <body>.
describe("storage popover — keyboard", () => {
  function railState(): string | null {
    return container?.querySelector<HTMLElement>(".psl")?.getAttribute("data-right") ?? null;
  }

  const bucket = { bytes: 1024, fileCount: 1 };
  const snapshot: StorageSnapshot = {
    capturedAt: "2026-05-15T18:24:00.000Z",
    totalBytes: 8192,
    sourceCaptures: { ...bucket, captureCount: 1, documentsBytes: 1024, homeBytes: 0, appSupportBytes: 0 },
    renderCache: bucket,
    chromiumHttpCache: { ...bucket, reportedBytes: 1024, limitBytes: 4096 },
    chromiumCodeCache: bucket,
    chromiumGpuCaches: bucket,
    database: { bytes: 2048, walBytes: 0, shmBytes: 0, pageCount: 2, pageSize: 1024, freelistCount: 0 },
    otherAppSupport: bucket
  };

  test("Escape closes the popover only, and focus goes back to its trigger", async () => {
    const base = dispatchMock.getMockImplementation()!;
    dispatchMock.mockImplementation(async (name: string, ...rest: unknown[]) =>
      name === "storage:snapshot" ? ok(snapshot) : base(name, ...rest)
    );
    await renderLibrary();
    expect(railState()).toBe("pinned");
    const trigger = container!.querySelector<HTMLButtonElement>(".psl__storage-trigger")!;
    trigger.focus();
    await act(async () => {
      trigger.click();
      await Promise.resolve();
    });
    const popover = container!.querySelector<HTMLElement>(".psl__storage-popover");
    expect(popover).not.toBeNull();
    const clear = popover!.querySelector<HTMLButtonElement>("button:not([disabled])");
    (clear ?? trigger).focus();
    await act(async () => {
      document.activeElement!.dispatchEvent(
        new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })
      );
      await Promise.resolve();
    });
    expect(container!.querySelector(".psl__storage-popover")).toBeNull();
    expect(railState()).toBe("pinned");
    expect(document.activeElement).toBe(trigger);
  });
});

describe("cart selection mode", () => {
  test("an empty cart leaves data-selecting off the library root", async () => {
    await renderLibrary();
    const shell = container?.querySelector<HTMLElement>(".psl");
    expect(shell).not.toBeNull();
    expect(shell?.getAttribute("data-selecting")).toBeNull();
  });

  test("a non-empty cart flips the library root into selection mode", async () => {
    // `.psl[data-selecting="cart"] .psl__cell-cart { opacity: .9 }` is
    // what makes EVERY tile's checkbox visible at rest once anything is
    // collected — the "Photos / Drive" behavior. The attribute is fed by
    // the cart's empty↔non-empty edge, so this is the whole contract.
    cartState = { ...emptyCart, captureIds: ["cap_image"] };
    await renderLibrary();

    const shell = container?.querySelector<HTMLElement>(".psl");
    expect(shell?.getAttribute("data-selecting")).toBe("cart");
  });
});
