// @vitest-environment jsdom

import { act, createElement, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import type { CaptureEnrichment, CaptureRecord, DraftCart } from "@pwrsnap/shared";
import { baseSettings } from "../../settings/__tests__/settings-fixture";
import { DetailRail } from "../DetailRail";
import { GroupFilmstrip } from "../GroupFilmstrip";
import { CartPanel } from "../CartPanel";
import { CartProvider } from "../CartContext";
import {
  createLibraryGroupActions,
  resolveCaptureTimelineTarget,
  resolveGroupMemberAfterRemoval,
  synthesizeCollapsedGroupRecord,
  useSelectedCaptureGroup
} from "../useCaptureSet";
import type { LibraryAction, LibraryView } from "../library-view";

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
    if (name === "cart:get") return { ok: true, value: { ...cart, sequence: 0 } };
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

describe("useSelectedCaptureGroup, resolveCaptureTimelineTarget, and createLibraryGroupActions regressions", () => {
  test("setActiveSetMemberId before library:set resolves is preserved instead of overwritten with members[0]", async () => {
    const members = [makeCapture("cap_g1", 0), makeCapture("cap_g2", 1), makeCapture("cap_g3", 2)];
    const rep = synthesizeCollapsedGroupRecord(members)!;
    let resolveSet!: (v: unknown) => void;
    const dispatch = vi.fn((channel: string) => {
      if (channel === "library:set") {
        return new Promise((resolve) => {
          resolveSet = resolve;
        });
      }
      return Promise.resolve({ ok: true, value: undefined });
    });
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch,
      on: () => () => undefined
    };

    let latestApi!: ReturnType<typeof useSelectedCaptureGroup>;
    function Harness({ selected }: { selected: CaptureRecord | null }) {
      const viewRef = useRef<LibraryView>(
        selected === null
          ? { kind: "grid", selectedRecordId: null }
          : { kind: "focus", selectedRecordId: selected.id, returnAnchor: { scrollTop: 0, cellId: selected.id } }
      );
      const recordsRef = useRef<CaptureRecord[]>([]);
      latestApi = useSelectedCaptureGroup(
        selected,
        recordsRef,
        viewRef,
        vi.fn(),
        vi.fn(),
        async () => undefined,
        vi.fn()
      );
      return null;
    }

    const { root: r } = mountHost();
    await act(async () => {
      r.render(createElement(Harness, { selected: null }));
    });
    // Switch to the collapsed group AND target member #2 before library:set resolves.
    await act(async () => {
      latestApi.setActiveSetMemberId("cap_g2");
      r.render(createElement(Harness, { selected: rep }));
    });
    await act(async () => {
      resolveSet({ ok: true, value: { setId: "set_group_test1", members } });
    });
    expect(latestApi.activeGroupMemberRecord?.id).toBe("cap_g2");
  });

  test("trashSetMemberById, removeSetMemberById, and ungroupSetById retain target and await refreshLibrary before navigating", async () => {
    const members = [makeCapture("cap_g1", 0), makeCapture("cap_g2", 1), makeCapture("cap_g3", 2)];
    const order: string[] = [];
    let releaseRefresh!: () => void;
    const refreshLibrary = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          order.push("refresh:start");
          releaseRefresh = () => {
            order.push("refresh:end");
            resolve();
          };
        })
    );
    const retainOpenedRecord = vi.fn((rec: CaptureRecord) => order.push(`retain:${rec.id}`));
    const viewDispatch = vi.fn((action: LibraryAction) => order.push(`dispatch:${action.type}`));
    const dispatch = vi.fn(async (channel: string) => {
      if (channel === "library:set") {
        return { ok: true, value: { setId: "set_group_test1", members: [members[0]!, members[1]!] } };
      }
      if (channel === "library:removeFromSet") {
        return { ok: true, value: { setId: "set_group_test1", remainingCount: 2 } };
      }
      if (channel === "library:ungroupSet") {
        return { ok: true, value: { captureIds: ["cap_g1", "cap_g2", "cap_g3"] } };
      }
      return { ok: true, value: {} };
    });
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch,
      on: () => () => undefined
    };

    const viewRef = {
      current: {
        kind: "focus",
        selectedRecordId: "cap_g3",
        returnAnchor: { scrollTop: 0, cellId: "cap_g3" }
      } as LibraryView
    };
    const actions = createLibraryGroupActions({
      captureSetMembersRef: { current: members },
      activeSetMemberIdRef: { current: "cap_g1" },
      setActiveSetMemberId: vi.fn(),
      visibleRecordsRef: { current: [] },
      viewRef,
      viewDispatch,
      refreshLibrary,
      retainOpenedRecord,
      runExclusiveCaptureMutation: (_key, work) => {
        void work();
      },
      holdMutationRecords: vi.fn(),
      releaseMutationRecords: vi.fn(),
      mutateCaptures: async (_ch, ids) => ({ succeededIds: [...ids], failures: [] }),
      navigateAfterSuccessfulDeletes: vi.fn(),
      recordSuccessfulDelete: vi.fn(),
      mutationFailureMessage: () => "failed",
      setActionError: vi.fn()
    });

    const flushMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    // 1. Trashing the representative member (cap_g3) must NOT navigate until refreshLibrary resolves.
    actions.trashSetMemberById("cap_g3");
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g2", "refresh:start"]);
    expect(viewDispatch).not.toHaveBeenCalled();
    releaseRefresh();
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g2", "refresh:start", "refresh:end", "dispatch:NAVIGATE"]);

    // 2. Detaching the representative member (cap_g3) awaits refreshLibrary before NAVIGATE.
    order.length = 0;
    actions.removeSetMemberById("cap_g3");
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g2", "refresh:start"]);
    releaseRefresh();
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g2", "refresh:start", "refresh:end", "dispatch:NAVIGATE"]);

    // 3. Ungrouping while viewing cap_g1 retains standalone cap_g1 and awaits refreshLibrary before NAVIGATE.
    order.length = 0;
    actions.ungroupSetById("set_group_test1");
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g1", "refresh:start"]);
    releaseRefresh();
    await flushMicrotasks();
    expect(order).toEqual(["retain:cap_g1", "refresh:start", "refresh:end", "dispatch:NAVIGATE"]);
  });

  test("resolveCaptureTimelineTarget maps collapsed preview, 4th+ member, and off-page group members to their representative", async () => {
    const members = [
      makeCapture("cap_1", 0),
      makeCapture("cap_2", 1),
      makeCapture("cap_3", 2),
      makeCapture("cap_4", 3)
    ];
    const rep = synthesizeCollapsedGroupRecord(members)!;
    const offPageMembers = [
      { ...makeCapture("off_1", 0), set_id: "set_offpage_1" },
      { ...makeCapture("off_2", 1), set_id: "set_offpage_1" }
    ];
    const dispatch = vi.fn(async (channel: string, req: { id?: string; setId?: string }) => {
      if (channel === "library:byId" && req.id === "cap_4") return { ok: true, value: members[3] };
      if (channel === "library:byId" && req.id === "off_1") return { ok: true, value: offPageMembers[0] };
      if (channel === "library:set" && req.setId === "set_offpage_1") {
        return { ok: true, value: { setId: "set_offpage_1", members: offPageMembers } };
      }
      return { ok: true, value: null };
    });
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch,
      on: () => () => undefined
    };

    const retained: CaptureRecord[] = [];
    const recordsRef = { current: [rep] };
    // Preview member resolves synchronously to rep + member.
    expect(await resolveCaptureTimelineTarget("cap_1", recordsRef, (r) => retained.push(r))).toEqual({
      timelineId: "cap_4",
      memberId: "cap_1"
    });
    // 4th member (not in 3-item preview, though here cap_4 IS rep; test cap_3 when preview truncated):
    const repShortPreview = { ...rep, set_preview: rep.set_preview?.slice(0, 2) };
    const dispatch3 = vi.fn(async (channel: string, req: { id?: string }) => {
      if (channel === "library:byId" && req.id === "cap_3") return { ok: true, value: members[2] };
      return { ok: true, value: null };
    });
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch: dispatch3,
      on: () => () => undefined
    };
    expect(
      await resolveCaptureTimelineTarget("cap_3", { current: [repShortPreview] }, (r) => retained.push(r))
    ).toEqual({
      timelineId: "cap_4",
      memberId: "cap_3"
    });

    // Off-page group member synthesizes and retains its collapsed rep (off_2) and focuses off_1.
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch,
      on: () => () => undefined
    };
    expect(await resolveCaptureTimelineTarget("off_1", recordsRef, (r) => retained.push(r))).toEqual({
      timelineId: "off_2",
      memberId: "off_1"
    });
    expect(retained).toHaveLength(1);
    expect(retained[0]!.id).toBe("off_2");
    expect(retained[0]!.set_count).toBe(2);
  });

  test("handleCartSavedAsGroup selects off-page groups immediately and never hijacks selection if the user navigated away", async () => {
    const offPageMembers = [
      { ...makeCapture("off_1", 0), set_id: "set_offpage_2" },
      { ...makeCapture("off_2", 1), set_id: "set_offpage_2" }
    ];
    let releaseRefresh!: () => void;
    const refreshLibrary = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseRefresh = resolve;
        })
    );
    const dispatch = vi.fn(async (channel: string) => {
      if (channel === "library:set") {
        return { ok: true, value: { setId: "set_offpage_2", members: offPageMembers } };
      }
      return { ok: true, value: undefined };
    });
    (window as unknown as { pwrsnapApi: unknown }).pwrsnapApi = {
      dispatch,
      on: () => () => undefined
    };

    const retained: CaptureRecord[] = [];
    const viewDispatch = vi.fn();
    const viewRef = { current: { kind: "grid", selectedRecordId: "cap_start" } as LibraryView };
    let latestApi!: ReturnType<typeof useSelectedCaptureGroup>;
    function Harness() {
      const recordsRef = useRef<CaptureRecord[]>([]);
      latestApi = useSelectedCaptureGroup(
        null,
        recordsRef,
        viewRef,
        viewDispatch,
        vi.fn(),
        refreshLibrary,
        (rec) => retained.push(rec)
      );
      return null;
    }

    const { root: r } = mountHost();
    await act(async () => {
      r.render(createElement(Harness));
    });

    // Case 1: off-page Cart group is retained and selected immediately.
    await act(async () => {
      latestApi.handleCartSavedAsGroup("set_offpage_2");
      releaseRefresh();
    });
    expect(retained.map((rec) => rec.id)).toEqual(["off_2"]);
    expect(viewDispatch).toHaveBeenCalledWith(
      { type: "SELECT_IN_GRID", recordId: "off_2" },
      { history: "replace" }
    );

    // Case 2: user changes selection while refresh is in flight → no hijack.
    viewDispatch.mockClear();
    await act(async () => {
      latestApi.handleCartSavedAsGroup("set_offpage_2");
      viewRef.current = { kind: "grid", selectedRecordId: "cap_user_clicked" };
      releaseRefresh();
    });
    expect(viewDispatch).not.toHaveBeenCalled();
  });
});
