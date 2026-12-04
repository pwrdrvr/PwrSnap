// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { CaptureEnrichment, CaptureRecord, DraftCart } from "@pwrsnap/shared";
import { baseSettings } from "../../settings/__tests__/settings-fixture";
import { DetailRail } from "../DetailRail";
import { GroupFilmstrip } from "../GroupFilmstrip";
import { CartPanel } from "../CartPanel";
import { CartProvider } from "../CartContext";
import { resolveGroupMemberAfterRemoval } from "../useCaptureSet";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  if (typeof Element.prototype.scrollIntoView !== "function") {
    Element.prototype.scrollIntoView = vi.fn();
  }
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

function makeCapture(id: string, index: number): CaptureRecord {
  return {
    id,
    kind: "image",
    captured_at: `2026-11-20T12:00:0${index}.000Z`,
    legacy_src_path: null,
    bundle_path: `/tmp/${id}.pwrsnap`,
    flat_png_path: `/tmp/${id}.png`,
    bundle_modified_at: null,
    bundle_format_version: 2,
    bundle_edits_version: 0,
    width_px: 800,
    height_px: 600,
    device_pixel_ratio: 2,
    byte_size: 40_000,
    sha256: `sha_${id}`,
    source_app_bundle_id: "com.example.demo",
    source_app_name: "Demo App",
    source_window_title: `Window ${index + 1}`,
    edits_version: 0,
    has_alpha: false,
    deleted_at: null,
    set_id: "set_group_test1",
    set_index: index
  };
}

function emptyEnrichment(captureId: string): CaptureEnrichment {
  return {
    captureId,
    latestRunId: null,
    status: null,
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

function installFakeApi(cart: DraftCart) {
  const dispatch = vi.fn(async (name: string) => {
    if (name === "settings:read") return { ok: true, value: baseSettings };
    if (name === "codex:enrichment") return { ok: true, value: emptyEnrichment("cap_g1") };
    if (name === "codex:budgetStatus") {
      return {
        ok: true,
        value: {
          mode: "available",
          tokensAvailable: 5,
          capacity: 5,
          refillIntervalMs: 30_000,
          nextTokenAt: null,
          limitedAttemptsLastHour: 0,
          disableThreshold: 3,
          disabledAt: null
        }
      };
    }
    if (name === "capture:presetMetrics") return { ok: true, value: { metrics: [] } };
    if (name === "cart:get") return { ok: true, value: cart };
    if (name === "cart:clear") return { ok: true, value: { ...cart, captureIds: [] } };
    if (name === "sizzle:list") return { ok: true, value: { projects: [] } };
    if (name === "library:listByIdsWithMetadata") return { ok: true, value: { rows: [] } };
    if (name === "library:createSet") {
      return {
        ok: true,
        value: { setId: "set_from_cart_1", captureIds: cart.captureIds }
      };
    }
    if (name === "cart:contactSheet") {
      return {
        ok: true,
        value: { width: 1600, height: 1200, imageCount: 3, scaledDown: false }
      };
    }
    return { ok: true, value: undefined };
  });

  (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
    dispatch,
    on: () => () => undefined,
    startDrag: vi.fn(),
    startCartZipDrag: vi.fn(),
    startCartFilesDrag: vi.fn(),
    startCartContactSheetDrag: vi.fn()
  };

  return { dispatch };
}

afterEach(async () => {
  await act(async () => {
    root?.unmount();
  });
  container?.remove();
  container = null;
  root = null;
});

function mountHost(): { host: HTMLDivElement; root: Root } {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  return { host: container, root };
}

describe("GroupFilmstrip & resolveGroupMemberAfterRemoval", () => {
  test("resolveGroupMemberAfterRemoval picks the next neighbor, or previous when removing the last", () => {
    const members = [makeCapture("a", 0), makeCapture("b", 1), makeCapture("c", 2)];
    expect(resolveGroupMemberAfterRemoval(members, "a", "a")).toBe("b");
    expect(resolveGroupMemberAfterRemoval(members, "b", "b")).toBe("c");
    expect(resolveGroupMemberAfterRemoval(members, "c", "c")).toBe("b");
    expect(resolveGroupMemberAfterRemoval(members, "a", "c")).toBe("c");
    expect(resolveGroupMemberAfterRemoval([members[0]!], "a", "a")).toBeNull();
  });

  test("GroupFilmstrip renders members in order and wires select, remove-from-group, and trash", async () => {
    const members = [makeCapture("cap_1", 0), makeCapture("cap_2", 1), makeCapture("cap_3", 2)];
    const onSelect = vi.fn();
    const onRemove = vi.fn();
    const onTrash = vi.fn();

    const { host, root: r } = mountHost();
    await act(async () => {
      r.render(
        createElement(GroupFilmstrip, {
          members,
          activeMemberId: "cap_2",
          onSelectMember: onSelect,
          onRemoveFromGroup: onRemove,
          onTrashMember: onTrash,
          confirmBeforeTrash: false
        })
      );
    });

    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".psl__group-member-btn")];
    expect(buttons).toHaveLength(3);
    expect(buttons[1]!.getAttribute("aria-pressed")).toBe("true");

    await act(async () => {
      buttons[2]!.click();
    });
    expect(onSelect).toHaveBeenCalledWith("cap_3");

    const removeBtn = host.querySelector<HTMLButtonElement>('[data-testid="group-member-remove-cap_1"]')!;
    expect(removeBtn).not.toBeNull();
    await act(async () => {
      removeBtn.click();
    });
    expect(onRemove).toHaveBeenCalledWith("cap_1");

    const trashBtn = host.querySelector<HTMLButtonElement>('[data-testid="group-member-trash-cap_2"]')!;
    expect(trashBtn).not.toBeNull();
    await act(async () => {
      trashBtn.click();
    });
    expect(onTrash).toHaveBeenCalledWith("cap_2");
  });
});

describe("DetailRail — Group Inspector reuses CartExportPanel", () => {
  test("defaults to Group (N) export via CartExportPanel, switches to This snap, and exposes Ungroup + Trash group", async () => {
    const members = [makeCapture("cap_g1", 0), makeCapture("cap_g2", 1), makeCapture("cap_g3", 2)];
    const { dispatch } = installFakeApi({
      name: "Untitled",
      captureIds: [],
      createdAt: "2026-11-20T12:00:00.000Z",
      modifiedAt: "2026-11-20T12:00:00.000Z"
    });
    const onSelectMember = vi.fn();
    const onRemoveMember = vi.fn();
    const onTrashMember = vi.fn();
    const onTrashGroup = vi.fn();
    const onUngroup = vi.fn();

    const { host, root: r } = mountHost();
    await act(async () => {
      r.render(
        createElement(
          CartProvider,
          null,
          createElement(DetailRail, {
            view: { kind: "grid", selectedRecordId: "cap_g3" },
            record: members[0]!,
            copyPulses: { low: 0, med: 0, high: 0 },
            pinned: true,
            onPinChange: () => undefined,
            confirmBeforeTrash: false,
            group: {
              setId: "set_group_test1",
              members,
              activeMemberId: "cap_g1",
              onSelectMember,
              onOpenMember: () => undefined,
              onRemoveMember,
              onTrashMember,
              onTrashGroup,
              onUngroup
            }
          })
        )
      );
    });

    // Grid Info tab includes the compact GroupFilmstrip for picking/detaching members.
    expect(host.querySelector('[data-testid="group-inspector-strip"]')).not.toBeNull();

    // Footer defaults to Group (3) export scope reusing CartExportPanel.
    const exportRegion = host.querySelector('[aria-label="Export the group as"]');
    expect(exportRegion).not.toBeNull();
    const scopeGroup = host.querySelector('[data-testid="group-export-scope"]')!;
    const [groupScopeTab, snapScopeTab] = [
      ...scopeGroup.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    ];
    expect(groupScopeTab!.getAttribute("aria-checked")).toBe("true");
    expect(groupScopeTab!.textContent).toBe("Group (3)");

    // Switch CartExportPanel mode to Contact sheet and click M → dispatches cart:contactSheet with all 3 member ids.
    const sheetModeBtn = [...exportRegion!.querySelectorAll<HTMLButtonElement>('[role="radio"]')].find((b) =>
      b.textContent?.includes("Contact sheet")
    )!;
    await act(async () => {
      sheetModeBtn.click();
    });
    const sheetButton = [...host.querySelectorAll<HTMLButtonElement>(".fo__copy-card button")].find((b) =>
      b.textContent?.includes("M")
    );
    expect(sheetButton).toBeDefined();
    await act(async () => {
      sheetButton!.click();
    });
    expect(dispatch).toHaveBeenCalledWith(
      "cart:contactSheet",
      expect.objectContaining({
        captureIds: ["cap_g1", "cap_g2", "cap_g3"],
        action: "copy"
      })
    );

    // Switching to "This snap" hides CartExportPanel and shows single-snap export.
    await act(async () => {
      snapScopeTab!.click();
    });
    expect(host.querySelector('[aria-label="Export the group as"]')).toBeNull();
    expect(snapScopeTab!.getAttribute("aria-checked")).toBe("true");

    // Switch back to Group scope to exercise Ungroup and Trash group controls.
    await act(async () => {
      groupScopeTab!.click();
    });

    // Ungroup and Trash group controls fire their respective handlers.
    const ungroupBtn = host.querySelector<HTMLButtonElement>('[data-testid="group-ungroup-btn"]')!;
    await act(async () => {
      ungroupBtn.click();
    });
    expect(onUngroup).toHaveBeenCalledTimes(1);

    const trashGroupBtn = host.querySelector<HTMLButtonElement>('[data-testid="group-trash-btn"]')!;
    await act(async () => {
      trashGroupBtn.click();
    });
    expect(onTrashGroup).toHaveBeenCalledTimes(1);
  });
});

describe("CartPanel — Save as group", () => {
  test("disables Save as group with 1 capture and groups + clears cart with 2+ captures", async () => {
    const singleCart: DraftCart = {
      name: "Draft",
      captureIds: ["cap_a"],
      createdAt: "2026-11-20T12:00:00.000Z",
      modifiedAt: "2026-11-20T12:00:00.000Z"
    };
    installFakeApi(singleCart);
    const { host, root: r } = mountHost();
    await act(async () => {
      r.render(createElement(CartProvider, null, createElement(CartPanel)));
    });
    expect(host.querySelector<HTMLButtonElement>('[data-testid="cart-save-as-group"]')?.disabled).toBe(true);

    // Remount with 2 captures in the cart.
    await act(async () => {
      r.unmount();
    });
    const multiCart: DraftCart = {
      name: "Draft",
      captureIds: ["cap_a", "cap_b"],
      createdAt: "2026-11-20T12:00:00.000Z",
      modifiedAt: "2026-11-20T12:00:00.000Z"
    };
    const { dispatch } = installFakeApi(multiCart);
    const onSavedAsGroup = vi.fn();
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <CartProvider>
          <CartPanel onSavedAsGroup={onSavedAsGroup} />
        </CartProvider>
      );
    });

    const saveBtn = host.querySelector<HTMLButtonElement>('[data-testid="cart-save-as-group"]')!;
    expect(saveBtn.disabled).toBe(false);
    await act(async () => {
      saveBtn.click();
    });
    expect(dispatch).toHaveBeenCalledWith("library:createSet", { captureIds: ["cap_a", "cap_b"] });
    expect(dispatch).toHaveBeenCalledWith("cart:clear", {});
    expect(onSavedAsGroup).toHaveBeenCalledWith("set_from_cart_1");
  });
});
