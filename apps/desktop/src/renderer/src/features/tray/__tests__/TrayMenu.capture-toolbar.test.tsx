// @vitest-environment jsdom

// The tray's capture toolbar: Full screen, All screens (one image each),
// All screens (one stitched image), Timed. It replaced a three-row tile
// grid whose Region and Window tiles duplicated Quick Capture and whose
// All Screens tile hid its output behind a remembered N× / 1× toggle.

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  acceleratorToDisplayText,
  DEFAULT_HOTKEYS,
  type HotkeyRegistrationStatusSnapshot,
  type HotkeySettingKey,
  type Settings,
  type ShortcutPlatform
} from "@pwrsnap/shared";
import { TrayMenu } from "../TrayMenu";

let currentHotkeys: Settings["hotkeys"] = DEFAULT_HOTKEYS;

vi.mock("../../../lib/useLibrary", () => ({
  useLibrary: () => ({ rows: [] })
}));

vi.mock("../../shared/useHotkeys", () => ({
  useHotkeys: () => currentHotkeys
}));

vi.mock("../../shared/usePresetRenderMetrics", () => ({
  usePresetRenderMetrics: () => null
}));

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  (globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver =
    class ResizeObserver {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    } as unknown as typeof ResizeObserver;
});

let container: HTMLDivElement | null = null;
let root: Root | null = null;

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  container = null;
  root = null;
  currentHotkeys = DEFAULT_HOTKEYS;
  vi.restoreAllMocks();
});

type KeyState = "unbound" | "active" | "inactive" | "suspended" | "stale";

function installFakeApi(options: {
  platform: string;
  displays: number;
  status: HotkeyRegistrationStatusSnapshot | null;
}): ReturnType<typeof vi.fn> {
  const dispatch = vi.fn(async (name: string) => {
    if (name === "recording:state") return { ok: true, value: { phase: "idle" } };
    if (name === "system:listDisplays") {
      return {
        ok: true,
        value: { displays: Array.from({ length: options.displays }, (_, i) => ({ id: i + 1 })) }
      };
    }
    if (name === "settings:hotkeyStatus") {
      return options.status === null
        ? { ok: false, error: { kind: "internal", code: "x", message: "x" } }
        : { ok: true, value: options.status };
    }
    return { ok: true, value: undefined };
  });
  Object.defineProperty(window, "pwrsnapApi", {
    configurable: true,
    value: {
      platform: options.platform,
      dispatch,
      on: () => () => undefined,
      requestTrayResize: vi.fn()
    }
  });
  return dispatch;
}

async function mount(): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(TrayMenu)));
}

async function unmount(): Promise<void> {
  await act(async () => root?.unmount());
  container?.remove();
  container = null;
  root = null;
}

function tools(): HTMLButtonElement[] {
  return [...(container?.querySelectorAll<HTMLButtonElement>(".ps-tray__tools > button") ?? [])];
}

function tool(label: string): HTMLButtonElement {
  const found = tools().find((b) => b.getAttribute("aria-label") === label);
  if (found === undefined) throw new Error(`missing toolbar button "${label}"`);
  return found;
}

const FULL = "Capture full screen";
const SPLIT = "Capture all screens as a group, one image per display";
const STITCHED = "Capture all screens as one stitched image";
const TIMED = "Timed capture";

describe("TrayMenu capture toolbar", () => {
  test("is one row of four named, tooltipped icon buttons and has no Region or Window", async () => {
    installFakeApi({ platform: "darwin", displays: 2, status: null });
    await mount();

    expect(tools().map((b) => b.getAttribute("aria-label"))).toEqual([FULL, SPLIT, STITCHED, TIMED]);
    for (const button of tools()) {
      // Named by aria-label, described by the fast tooltip, never `title`.
      expect(button.getAttribute("data-tip")).toBeTruthy();
      expect(button.getAttribute("data-tip-detail")).toBeTruthy();
      expect(button.hasAttribute("title")).toBe(false);
    }
    // Quick Capture covers both: no control anywhere in the popover is
    // named Region or Window any more.
    const names = [...(container?.querySelectorAll("button") ?? [])].map(
      (b) => `${b.getAttribute("aria-label") ?? ""} ${b.textContent ?? ""}`
    );
    expect(names.some((n) => /\bRegion\b|\bWindow\b/u.test(n))).toBe(false);
  });

  test("each button runs its own capture; the two All Screens buttons carry their output", async () => {
    const dispatch = installFakeApi({ platform: "darwin", displays: 3, status: null });
    await mount();

    await act(async () => tool(FULL).click());
    expect(dispatch).toHaveBeenLastCalledWith("capture:fullScreen", {});
    await act(async () => tool(SPLIT).click());
    expect(dispatch).toHaveBeenLastCalledWith("capture:allScreens", { mode: "split" });
    await act(async () => tool(STITCHED).click());
    expect(dispatch).toHaveBeenLastCalledWith("capture:allScreens", { mode: "stitched" });
    // Clicking stitched leaves no mode behind: split is still split.
    await act(async () => tool(SPLIT).click());
    expect(dispatch).toHaveBeenLastCalledWith("capture:allScreens", { mode: "split" });
    await act(async () => tool(TIMED).click());
    expect(dispatch).toHaveBeenLastCalledWith(
      "capture:interactive",
      expect.objectContaining({ mode: "timed" })
    );
  });

  test.each([
    { displays: 1, split: null, stitched: null },
    { displays: 2, split: "×2", stitched: "×1" },
    { displays: 4, split: "×4", stitched: "×1" }
  ])("badges the All Screens buttons only with more than one display ($displays)", async (c) => {
    installFakeApi({ platform: "darwin", displays: c.displays, status: null });
    await mount();
    const badge = (b: HTMLButtonElement): string | null =>
      b.querySelector(".ps-tool__badge")?.textContent ?? null;
    expect(badge(tool(SPLIT))).toBe(c.split);
    expect(badge(tool(STITCHED))).toBe(c.stitched);
    expect(badge(tool(TIMED))).toBe("5s");
    // Main saves a group only with 2+ displays; one display is an
    // ordinary snap, so the tooltip must not promise a group.
    expect(/group/iu.test(tool(SPLIT).getAttribute("data-tip-detail") ?? "")).toBe(
      c.displays > 1
    );
  });

  // Oracle: a button's tooltip chord is the platform's display text for
  // its hotkey when, and only when, that hotkey is bound and registered as
  // that exact accelerator. Every state combination for the three keys the
  // toolbar advertises, on both shortcut platforms.
  const STATES: KeyState[] = ["unbound", "active", "inactive", "suspended", "stale"];
  const KEYS = [
    { label: FULL, key: "fullScreen", accel: "CommandOrControl+Shift+F" },
    { label: STITCHED, key: "allScreens", accel: "CommandOrControl+Shift+A" },
    { label: TIMED, key: "timed", accel: "CommandOrControl+Shift+T" }
  ] as const;
  const combos: KeyState[][] = [];
  for (const a of STATES) for (const b of STATES) for (const c of STATES) combos.push([a, b, c]);

  test.each(["darwin", "win32"] as const)(
    "shows a chord exactly when its hotkey is active (%s, every state combination)",
    async (platform: ShortcutPlatform) => {
      for (const combo of combos) {
        const hotkeys: Settings["hotkeys"] = { ...DEFAULT_HOTKEYS };
        const status = {} as Record<HotkeySettingKey, unknown>;
        for (const key of Object.keys(hotkeys) as HotkeySettingKey[]) {
          status[key] = { key, accelerator: hotkeys[key], state: "unbound", failure: null };
        }
        KEYS.forEach(({ key, accel }, i) => {
          const state = combo[i]!;
          hotkeys[key] = state === "unbound" ? "" : accel;
          status[key] = {
            key,
            accelerator: state === "stale" ? "CommandOrControl+Shift+9" : hotkeys[key],
            state: state === "stale" ? "active" : state,
            failure: null
          };
        });
        currentHotkeys = hotkeys;
        installFakeApi({
          platform,
          displays: 2,
          status: status as HotkeyRegistrationStatusSnapshot
        });
        await mount();

        KEYS.forEach(({ label, accel }, i) => {
          const expected =
            combo[i] === "active" ? acceleratorToDisplayText(accel, platform) : null;
          expect(
            tool(label).getAttribute("data-tip-keys"),
            `${label} with ${combo.join("/")} on ${platform}`
          ).toBe(expected);
        });
        // The split button never claims the All Screens chord: that
        // hotkey captures stitched.
        expect(tool(SPLIT).hasAttribute("data-tip-keys")).toBe(false);
        await unmount();
      }
    },
    60_000
  );
});
