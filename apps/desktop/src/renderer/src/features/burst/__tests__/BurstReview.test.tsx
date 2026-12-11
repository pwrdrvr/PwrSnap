// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type { BurstSessionView } from "@pwrsnap/shared";

const mocks = vi.hoisted(() => ({
  dispatch: vi.fn(),
  startBurstDrag: vi.fn()
}));

vi.mock("../../../lib/pwrsnap", () => ({
  dispatch: (...args: unknown[]) => mocks.dispatch(...args),
  startBurstDrag: (...args: unknown[]) => mocks.startBurstDrag(...args)
}));

import { BurstReview, readBurstId } from "../BurstReview";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let container: HTMLDivElement;
let root: Root;

function view(overrides: Partial<BurstSessionView> = {}): BurstSessionView {
  // Five stills; a 0.9 s still screen between the 3rd and 4th.
  const offsets = [0, 100, 200, 1100, 1200];
  return {
    burstId: "burst-abc123",
    frames: offsets.map((offsetMs, i) => ({
      index: 10 + i,
      capturedAt: new Date(Date.UTC(2026, 10, 21, 9, 15, 30) + offsetMs).toISOString(),
      offsetMs,
      widthPx: 800,
      heightPx: 600,
      url: `pwrsnap-screen://b/burst-abc123/${10 + i}`,
      thumbUrl: `pwrsnap-screen://b/burst-abc123/${10 + i}/thumb`
    })),
    evictedFrames: 0,
    droppedFrames: 0,
    keptIndexes: [],
    sourceAppName: "Cereal Mixer",
    devicePixelRatio: 2,
    fps: 10,
    ...overrides
  };
}

async function mount(): Promise<void> {
  await act(async () => {
    root.render(createElement(BurstReview, { burstId: "burst-abc123" }));
  });
}

async function press(key: string, init: KeyboardEventInit = {}): Promise<void> {
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }));
  });
}

const $ = (testId: string) => container.querySelector<HTMLElement>(`[data-testid="${testId}"]`);
const $$ = (testId: string) => [...container.querySelectorAll<HTMLElement>(`[data-testid="${testId}"]`)];
const chosen = () => $$("burst-thumb").filter((t) => t.dataset.chosen === "true").map((t) => Number(t.dataset.index));
const current = () => Number(container.querySelector<HTMLElement>('[aria-current="true"]')?.dataset.index);

type LayoutProp = "offsetLeft" | "offsetWidth" | "clientWidth" | "scrollWidth";

/** Give elements layout boxes jsdom doesn't compute; returns the undo. */
function stubLayout(props: Record<LayoutProp, (el: HTMLElement) => number>): () => void {
  // Only HTMLElement.prototype's OWN descriptors: clientWidth / scrollWidth
  // live on Element.prototype, and the undo must not copy them down.
  const saved = (Object.keys(props) as LayoutProp[]).map(
    (name) => [name, Object.getOwnPropertyDescriptor(HTMLElement.prototype, name)] as const
  );
  for (const [name, get] of Object.entries(props) as [LayoutProp, (el: HTMLElement) => number][]) {
    Object.defineProperty(HTMLElement.prototype, name, {
      configurable: true,
      get(this: HTMLElement) {
        return get(this);
      }
    });
  }
  return () => {
    for (const [name, descriptor] of saved) {
      if (descriptor === undefined) delete (HTMLElement.prototype as unknown as Record<string, unknown>)[name];
      else Object.defineProperty(HTMLElement.prototype, name, descriptor);
    }
  };
}

beforeEach(() => {
  mocks.dispatch.mockReset();
  mocks.startBurstDrag.mockReset();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

describe("BurstReview", () => {
  test("reads the burst id from the hash and nothing else", () => {
    expect(readBurstId("#stage=burst-review&burst=abcDEF_12-")).toBe("abcDEF_12-");
    expect(readBurstId("#stage=burst-review&burst=../x")).toBeNull();
    expect(readBurstId("#stage=burst-review")).toBeNull();
  });

  test("opens on the newest still, marks the still gap, and keeps what the keys chose", async () => {
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") return { ok: true, value: view() };
      if (channel === "burst:keep") return { ok: true, value: { captureIds: ["a", "b", "c"] } };
      throw new Error(`unexpected ${channel}`);
    });
    await mount();

    expect(current()).toBe(14);
    expect($("burst-stage-img")?.getAttribute("src")).toBe("pwrsnap-screen://b/burst-abc123/14");
    // The strip draws thumbnails, never the full stills.
    expect($$("burst-thumb").map((t) => t.querySelector("img")?.getAttribute("src"))).toEqual(
      [10, 11, 12, 13, 14].map((i) => `pwrsnap-screen://b/burst-abc123/${i}/thumb`)
    );
    expect($$("burst-gap")).toHaveLength(1);
    expect($("burst-keep")).toHaveProperty("disabled", true);

    await press("ArrowLeft");
    await press("ArrowLeft");
    expect(current()).toBe(12);
    await press(" ");
    expect(chosen()).toEqual([12]);
    await press("ArrowLeft", { shiftKey: true });
    await press("ArrowLeft", { shiftKey: true });
    expect(chosen()).toEqual([10, 11, 12]);
    expect($("burst-chosen-count")?.textContent).toBe("3 of 5");
    // The preview label counts from the first CHOSEN still (10), so 12 is +0.200 s.
    await press("ArrowRight");
    await press("ArrowRight");
    expect($("burst-stamp-preview")?.textContent).toMatch(/\(\+0\.200 s\)$/);

    await press("Enter", { metaKey: true });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:keep", {
      burstId: "burst-abc123",
      frameIndexes: [10, 11, 12],
      stampTime: true,
      pointer: true,
      group: true
    });
  });

  test("the strip keeps the still on the stage in its middle as the keys step", async () => {
    // jsdom has no layout: give the strip and its thumbs the boxes a
    // 320 px wide strip of 132 px thumbs, 8 px apart, 20 px padding has.
    const box = (el: HTMLElement) => {
      const pos = $$("burst-thumb").indexOf(el);
      return { left: 20 + pos * 140, width: 132 };
    };
    const restore = stubLayout({
      offsetLeft: (el) => (el.dataset.testid === "burst-thumb" ? box(el).left : 0),
      offsetWidth: (el) => (el.dataset.testid === "burst-thumb" ? box(el).width : 0),
      clientWidth: (el) => (el.dataset.testid === "burst-strip" ? 320 : 0),
      scrollWidth: (el) => (el.dataset.testid === "burst-strip" ? 20 + 5 * 140 - 8 + 20 : 0)
    });
    try {
      mocks.dispatch.mockResolvedValue({ ok: true, value: view() });
      await mount();
      const strip = $("burst-strip")!;
      // Opens on the newest still: the strip is at its right end.
      expect(current()).toBe(14);
      expect(strip.scrollLeft).toBe(412);
      await press("ArrowLeft");
      await press("ArrowLeft");
      // Still 12 (3rd of 5) is centred: 20 + 2·140 + 66 − 160.
      expect(current()).toBe(12);
      expect(strip.scrollLeft).toBe(206);
      await press("Home");
      expect(strip.scrollLeft).toBe(0);
      // A click on a still already in view puts it on the stage but leaves
      // the strip still, so the next click lands where the user aims.
      await act(async () => {
        $$("burst-thumb")[1]!.click();
      });
      expect(current()).toBe(11);
      expect(strip.scrollLeft).toBe(0);
      await act(async () => {
        $$("burst-thumb-check")[1]!.click();
      });
      expect(chosen()).toEqual([11]);
      expect(strip.scrollLeft).toBe(0);
      // A click on a still half out of view scrolls just enough to show it
      // (20 px margin): 20 + 2·140 + 132 + 20 − 320.
      await act(async () => {
        $$("burst-thumb")[2]!.click();
      });
      expect(current()).toBe(12);
      expect(strip.scrollLeft).toBe(132);
      // The keys centre again: still 13 is 20 + 3·140 + 66 − 160.
      await press("ArrowRight");
      expect(current()).toBe(13);
      expect(strip.scrollLeft).toBe(346);
    } finally {
      restore();
    }
  });

  test("A chooses everything keepable, then nothing", async () => {
    mocks.dispatch.mockResolvedValue({ ok: true, value: view({ keptIndexes: [11] }) });
    await mount();
    await press("a");
    expect(chosen()).toEqual([10, 12, 13, 14]);
    await press("a");
    expect(chosen()).toEqual([]);
  });

  test("a keep that fails part way says so and shows what did land", async () => {
    let gets = 0;
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") {
        gets += 1;
        return { ok: true, value: gets === 1 ? view() : view({ keptIndexes: [13] }) };
      }
      if (channel === "burst:keep") {
        return { ok: false, error: { kind: "persistence", code: "disk_full", message: "The disk is full" } };
      }
      throw new Error(`unexpected ${channel}`);
    });
    await mount();
    await press(" "); // 14
    await press("ArrowLeft");
    await press(" "); // 13
    await act(async () => {
      $("burst-keep")!.click();
    });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("The disk is full");
    const kept = $$("burst-thumb").filter((t) => t.dataset.kept === "true").map((t) => Number(t.dataset.index));
    expect(kept).toEqual([13]);
    // 13 is a snap now; only 14 is still waiting to be kept.
    expect(chosen()).toEqual([14]);
    expect($("burst-keep")?.textContent).toBe("Keep 1 snap");
  });

  test("Discard all asks once more before deleting", async () => {
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") return { ok: true, value: view() };
      if (channel === "burst:discard") return { ok: true, value: undefined };
      throw new Error(`unexpected ${channel}`);
    });
    await mount();
    await act(async () => {
      $("burst-discard")!.click();
    });
    expect(mocks.dispatch).not.toHaveBeenCalledWith("burst:discard", expect.anything());
    expect($("burst-discard")?.textContent).toBe("Discard 5 stills?");
    await act(async () => {
      $("burst-discard")!.click();
    });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:discard", { burstId: "burst-abc123" });
  });

  test("the pointer is drawn over the still where it was, and the toggle hides it and leaves it off the snaps", async () => {
    const pointer = { url: "pwrsnap-screen://b/burst-abc123/pointer/0", left: 0.25, top: 0.5, width: 0.02, height: 0.04 };
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") {
        const v = view();
        // Only the newest still (14) had the pointer over it.
        v.frames[4] = { ...v.frames[4]!, pointer };
        return { ok: true, value: v };
      }
      if (channel === "burst:keep") return { ok: true, value: { captureIds: ["a"] } };
      throw new Error(`unexpected ${channel}`);
    });
    await mount();
    const drawn = $("burst-stage-pointer");
    expect(drawn?.getAttribute("src")).toBe(pointer.url);
    expect(drawn?.style.left).toBe("25%");
    expect(drawn?.style.top).toBe("50%");
    expect(drawn?.style.width).toBe("2%");
    expect(drawn?.style.height).toBe("4%");
    // The stage box carries the still's own aspect ratio for the overlay.
    expect(drawn?.parentElement?.style.getPropertyValue("--ps-burst-ar")).toBe(String(800 / 600));

    await press("ArrowLeft"); // 13: no pointer over it
    expect($("burst-stage-pointer")).toBeNull();
    await press("ArrowRight");
    expect($("burst-stage-pointer")).not.toBeNull();

    await act(async () => {
      $("burst-pointer")!.click();
    });
    expect($("burst-stage-pointer")).toBeNull();
    await press(" ");
    await press("Enter", { metaKey: true });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:keep", {
      burstId: "burst-abc123",
      frameIndexes: [14],
      stampTime: true,
      pointer: false
    });
  });

  test("a burst without a tracked pointer offers no pointer toggle", async () => {
    mocks.dispatch.mockResolvedValue({ ok: true, value: view() });
    await mount();
    expect($("burst-pointer")).toBeNull();
    expect($("burst-stage-pointer")).toBeNull();
  });

  test("a burst that already ended says so", async () => {
    mocks.dispatch.mockResolvedValue({
      ok: false,
      error: { kind: "validation", code: "burst_not_found", message: "gone" }
    });
    await mount();
    expect(container.textContent).toContain("This burst has ended");
  });

  test("Cmd/Ctrl-click toggles selection, Delete culls chosen stills (or stage still), and Cmd+Z/Shift+Z undoes/redoes", async () => {
    mocks.dispatch.mockResolvedValue({ ok: true, value: view() });
    await mount();

    // Cmd-click adds 10 and 12 without losing either.
    await act(async () => {
      $$("burst-thumb")[0]!.dispatchEvent(new MouseEvent("click", { bubbles: true, metaKey: true }));
    });
    await act(async () => {
      $$("burst-thumb")[2]!.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }));
    });
    expect(chosen()).toEqual([10, 12]);

    // Delete removes both chosen stills and advances focus to 13.
    await press("Backspace");
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([11, 13, 14]);
    expect(chosen()).toEqual([]);
    expect(current()).toBe(13);

    // With nothing chosen, Delete culls the focused stage still (13) and moves to 14.
    await press("Delete");
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([11, 14]);
    expect(current()).toBe(14);

    // Cmd+Z restores 13; second Cmd+Z restores 10 & 12 and re-selects the batch.
    await press("z", { metaKey: true });
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([11, 13, 14]);
    await press("z", { metaKey: true });
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([10, 11, 12, 13, 14]);
    expect(chosen()).toEqual([10, 12]);

    // Cmd+Shift+Z redoes removing 10 & 12.
    await press("z", { metaKey: true, shiftKey: true });
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([11, 13, 14]);
  });

  test("Copy sheet exports without saving to Library and flips Discard all into 1-click Done", async () => {
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") return { ok: true, value: view() };
      if (channel === "burst:exportSheet") {
        return {
          ok: true,
          value: { width: 2400, height: 1520, imageCount: 2, scaledDown: false, path: "/tmp/sheet.png" }
        };
      }
      if (channel === "burst:discard") return { ok: true, value: undefined };
      throw new Error(`unexpected ${channel}`);
    });
    await mount();

    await press(" "); // 14
    await press("ArrowLeft");
    await press(" "); // 13
    expect(chosen()).toEqual([13, 14]);
    expect($("burst-copy")?.textContent).toBe("Copy sheet");

    await act(async () => {
      $("burst-copy")!.click();
    });

    expect(mocks.dispatch).toHaveBeenCalledWith("burst:exportSheet", {
      burstId: "burst-abc123",
      frameIndexes: [13, 14],
      stampTime: true,
      pointer: true,
      size: "m",
      layout: { columns: "auto", spacing: "tight", background: "hatch" },
      action: "copy"
    });
    expect($("burst-notice")?.textContent).toContain("Copied 2400 × 1520 sheet of 2");
    expect($("burst-discard")?.textContent).toBe("Done");

    // 1-click Done discards immediately without asking twice.
    await act(async () => {
      $("burst-discard")!.click();
    });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:discard", { burstId: "burst-abc123" });
  });

  test("Stage Contact sheet preview, Export popover modes/drag, and Keep as 1 contact sheet work end-to-end", async () => {
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") return { ok: true, value: view() };
      if (channel === "burst:exportImages") return { ok: true, value: { fileCount: 3 } };
      if (channel === "burst:keepSheet") {
        return {
          ok: true,
          value: { captureId: "cap_sheet_9", width: 2400, height: 1600, imageCount: 3, scaledDown: false }
        };
      }
      throw new Error(`unexpected ${channel}`);
    });
    await mount();

    // Select 3 stills.
    await press(" "); // 14
    await press("ArrowLeft", { shiftKey: true });
    await press("ArrowLeft", { shiftKey: true });
    expect(chosen()).toEqual([12, 13, 14]);

    // Switch stage to Contact sheet preview.
    await act(async () => {
      $("burst-stage-mode-sheet")!.click();
    });
    expect($("burst-sheet-preview")).not.toBeNull();
    expect($$("burst-sheet-tile")).toHaveLength(3);
    expect($$("burst-sheet-caption")).toHaveLength(3);

    // Open Export popover, drag sheet M, switch to Copy all, copy High.
    await act(async () => {
      $("burst-export-trigger")!.click();
    });
    expect($("burst-export-popover")).not.toBeNull();

    await act(async () => {
      $("burst-drag-sheet-m")!.dispatchEvent(new Event("dragstart", { bubbles: true, cancelable: true }));
    });
    expect(mocks.startBurstDrag).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "sheet",
        burstId: "burst-abc123",
        frameIndexes: [12, 13, 14],
        size: "m"
      })
    );

    const copyAllTab = [...container.querySelectorAll<HTMLButtonElement>(".ps-burst__pop-mode")].find(
      (b) => b.textContent === "Copy all"
    )!;
    await act(async () => {
      copyAllTab.click();
    });
    await act(async () => {
      $("burst-export-copy-high")!.click();
    });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:exportImages", {
      burstId: "burst-abc123",
      frameIndexes: [12, 13, 14],
      stampTime: true,
      pointer: true,
      preset: "high",
      action: "copy"
    });

    // Escape closes the popover via useDismissable without clearing the burst selection.
    await press("Escape");
    expect($("burst-export-popover")).toBeNull();
    expect(chosen()).toEqual([12, 13, 14]);

    // Keep menu → Save as 1 contact sheet, Keep as group, or Keep N individual snaps.
    await act(async () => {
      $("burst-keep-menu-trigger")!.click();
    });
    expect($("burst-keep-menu")).not.toBeNull();
    expect($("burst-keep")?.textContent).toBe("Keep as group (3)");
    expect($("burst-keep-as-group")).not.toBeNull();
    expect($("burst-keep-as-snaps")).not.toBeNull();
    await act(async () => {
      $("burst-keep-as-sheet")!.click();
    });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:keepSheet", {
      burstId: "burst-abc123",
      frameIndexes: [12, 13, 14],
      stampTime: true,
      pointer: true,
      size: "m",
      layout: { columns: "auto", spacing: "tight", background: "hatch" }
    });
  });

  test("Keep menu lets the user explicitly keep individual snaps with group: false", async () => {
    mocks.dispatch.mockImplementation(async (channel: string) => {
      if (channel === "burst:get") return { ok: true, value: view() };
      if (channel === "burst:keep") return { ok: true, value: { captureIds: ["a", "b"] } };
      throw new Error(`unexpected ${channel}`);
    });
    await mount();

    await press(" "); // 14
    await press("ArrowLeft");
    await press(" "); // 13
    expect($("burst-keep")?.textContent).toBe("Keep as group (2)");

    await act(async () => {
      $("burst-keep-menu-trigger")!.click();
    });
    await act(async () => {
      $("burst-keep-as-snaps")!.click();
    });
    expect(mocks.dispatch).toHaveBeenCalledWith("burst:keep", {
      burstId: "burst-abc123",
      frameIndexes: [13, 14],
      stampTime: true,
      pointer: true,
      group: false
    });
  });

  test("undo and redo after Restore all keep selection empty when re-culled and restore stage focus on redo", async () => {
    mocks.dispatch.mockResolvedValue({ ok: true, value: view() });
    await mount();

    // Cull every frame, then Restore all.
    await press("a");
    await press("Backspace");
    expect($("burst-all-culled")).not.toBeNull();

    await act(async () => {
      $("burst-restore-all")!.click();
    });
    expect($$("burst-thumb")).toHaveLength(5);

    // Choose 2 stills, then Cmd+Z (undos Restore all → re-culls all 5 stills).
    await act(async () => {
      $$("burst-thumb-check")[0]!.click();
      $$("burst-thumb-check")[1]!.click();
    });
    expect(chosen()).toEqual([10, 11]);

    await press("z", { metaKey: true });
    expect($$("burst-thumb")).toHaveLength(0);
    expect($("burst-all-culled")).not.toBeNull();
    expect($("burst-chosen-count")?.textContent).toBe("0 of 0");
    expect($("burst-keep")).toHaveProperty("disabled", true);
    expect($("burst-copy")).toHaveProperty("disabled", true);

    // Cmd+Shift+Z (redoes Restore all → all 5 stills return and stage shows a real still, not "no stills").
    await press("z", { metaKey: true, shiftKey: true });
    expect($$("burst-thumb")).toHaveLength(5);
    expect($("burst-stage-img")).not.toBeNull();
    expect(container.textContent).not.toContain("has no stills");
  });

  test("Delete and Backspace still cull when focus is on a checkbox or toolbar button", async () => {
    mocks.dispatch.mockResolvedValue({ ok: true, value: view() });
    await mount();

    const checkBtn = $$("burst-thumb-check")[1]!;
    await act(async () => {
      checkBtn.focus();
      checkBtn.click();
    });
    expect(document.activeElement).toBe(checkBtn);
    expect(chosen()).toEqual([11]);

    // Dispatch Backspace with target = focused checkbox button.
    await act(async () => {
      checkBtn.dispatchEvent(new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true }));
    });
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([10, 12, 13, 14]);

    // Dispatch Delete with target = focused footer checkbox.
    const stampCheckbox = $("burst-stamp")!;
    await act(async () => {
      stampCheckbox.focus();
      stampCheckbox.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true, cancelable: true }));
    });
    // Current stage still (12) is culled.
    expect($$("burst-thumb").map((t) => Number(t.dataset.index))).toEqual([10, 13, 14]);
  });

  test("window shortcuts do not fire while the Export popover is open or while an export is in flight", async () => {
    let resolveExport!: (value: unknown) => void;
    mocks.dispatch.mockImplementation((channel: string) => {
      if (channel === "burst:get") return Promise.resolve({ ok: true, value: view() });
      if (channel === "burst:exportSheet") {
        return new Promise((resolve) => {
          resolveExport = resolve;
        });
      }
      throw new Error(`unexpected ${channel}`);
    });
    await mount();

    // Cull one still first so undoStack is non-empty, then select all remaining 4.
    await press("Backspace"); // removes 14
    await press("a");
    expect(chosen()).toEqual([10, 11, 12, 13]);
    const focusBefore = current();

    // Open Export popover: ArrowLeft, a, and Delete must NOT mutate strip or close popover.
    await act(async () => {
      $("burst-export-trigger")!.click();
    });
    expect($("burst-export-popover")).not.toBeNull();
    await press("ArrowLeft");
    await press("a");
    await press("Delete");
    expect($("burst-export-popover")).not.toBeNull();
    expect(chosen()).toEqual([10, 11, 12, 13]);
    expect(current()).toBe(focusBefore);

    // Close popover, start an in-flight Copy sheet export, and press Cmd+Z: must not mutate cullHistory.
    await press("Escape");
    expect($("burst-export-popover")).toBeNull();

    await act(async () => {
      $("burst-copy")!.click();
    });
    await press("z", { metaKey: true });
    expect($$("burst-thumb")).toHaveLength(4);
    expect(chosen()).toEqual([10, 11, 12, 13]);

    // Settle the pending export cleanly before unmount.
    await act(async () => {
      resolveExport({
        ok: true,
        value: { width: 2400, height: 1500, imageCount: 4, scaledDown: false, path: "/tmp/s.png" }
      });
    });
  });
});
