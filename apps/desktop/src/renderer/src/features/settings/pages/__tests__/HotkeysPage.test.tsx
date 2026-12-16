import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, test, vi } from "vitest";
import {
  DEFAULT_HOTKEYS,
  EVENT_CHANNELS,
  defaultHotkeysForPlatform,
  type HotkeyRegistrationStatusSnapshot,
  type Settings
} from "@pwrsnap/shared";
import { SettingsPatchError, type UseSettingsValue } from "../../useSettings";
import { HotkeysPage } from "../HotkeysPage";

beforeAll(() => {
  (globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT =
    true;
});

let contextValue: Pick<UseSettingsValue, "settings" | "patch">;

vi.mock("../../SettingsContext", () => ({
  useSettingsContext: (): Pick<UseSettingsValue, "settings" | "patch"> => contextValue
}));

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const patchMock = vi.fn(async (): Promise<void> => undefined);
const dispatchMock = vi.fn();

function deferredSignal(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = () => done();
  });
  return { promise, resolve };
}

function deferredValue<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function settingsWith(
  hotkeys: Settings["hotkeys"] = defaultHotkeysForPlatform("win32")
): Settings {
  // HotkeysPage deliberately consumes only this settings branch. Keeping the
  // fixture narrow makes a future unrelated Settings field irrelevant here.
  return { hotkeys } as unknown as Settings;
}

function activeStatus(
  hotkeys: Settings["hotkeys"]
): HotkeyRegistrationStatusSnapshot {
  const status = {} as HotkeyRegistrationStatusSnapshot;
  for (const key of Object.keys(DEFAULT_HOTKEYS) as Array<keyof typeof DEFAULT_HOTKEYS>) {
    const accelerator = hotkeys[key];
    status[key] = {
      key,
      accelerator,
      state: accelerator === "" ? "unbound" : "active",
      failure: null
    };
  }
  return status;
}

async function renderPage(
  settings = settingsWith(),
  options: {
    picker?: (action: unknown) => string;
    platform?: "linux" | "win32";
    hotkeyStatus?: HotkeyRegistrationStatusSnapshot;
    retryStatus?: HotkeyRegistrationStatusSnapshot;
    on?: (channel: string, handler: () => void) => () => void;
  } = {}
): Promise<HTMLDivElement> {
  const hotkeyStatus = options.hotkeyStatus ?? activeStatus(settings.hotkeys);
  dispatchMock.mockImplementation(
    async (name: string, req: Record<string, unknown>) => ({
      ok: true,
      value:
        name === "settings:gnomePicker" ? (options.picker?.(req.action) ?? "hidden") :
        name === "settings:beginHotkeyRecording"
          ? {
              sessionId: req.sessionId,
              generation: req.generation,
              accepted: true,
              expiresAt: Date.now() + 120_000
            }
          : name === "settings:endHotkeyRecording"
            ? { ended: true }
            : name === "settings:retryHotkey"
              ? structuredClone(options.retryStatus ?? hotkeyStatus)
              : structuredClone(hotkeyStatus)
    })
  );
  Object.defineProperty(window, "pwrsnapApi", {
    configurable: true,
    value: {
      platform: options.platform ?? "win32",
      dispatch: dispatchMock,
      on: options.on ?? (() => () => undefined)
    }
  });
  contextValue = {
    settings,
    patch: patchMock as unknown as UseSettingsValue["patch"]
  };
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root?.render(createElement(HotkeysPage)));
  return container;
}

function buttonByName(name: string): HTMLButtonElement {
  const button = Array.from(container?.querySelectorAll<HTMLButtonElement>("button") ?? []).find(
    (candidate) => candidate.getAttribute("aria-label")?.includes(name) === true
  );
  if (button === undefined) throw new Error(`Missing button: ${name}`);
  return button;
}

async function pressChord(key: string, code: string): Promise<void> {
  await act(async () => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        code,
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true
      })
    );
    window.dispatchEvent(
      new KeyboardEvent("keyup", {
        key,
        code,
        ctrlKey: true,
        shiftKey: true,
        bubbles: true,
        cancelable: true
      })
    );
    await Promise.resolve();
  });
}

afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  patchMock.mockReset();
  patchMock.mockResolvedValue(undefined);
  dispatchMock.mockReset();
  Reflect.deleteProperty(window, "pwrsnapApi");
});

describe("HotkeysPage recorder ownership", () => {
  test("picker setup waits for consent and shows the next step after each action", async () => {
    const picker = vi.fn()
      .mockReturnValueOnce("missing").mockReturnValueOnce("pending-login")
      .mockReturnValueOnce("disabled").mockReturnValueOnce("ready").mockReturnValueOnce("disabled");
    const view = await renderPage(settingsWith(defaultHotkeysForPlatform("linux")), { platform: "linux", picker });
    expect(picker.mock.calls).toEqual([["status"]]);
    expect(view.textContent).toContain("pointer");
    for (const [button, action, next] of [
      ["Install Extension", "install", "Sign out"],
      ["Check Again", "status", "Enable Extension"],
      ["Enable Extension", "enable", "Disable Extension"],
      ["Disable Extension", "disable", "Enable Extension"]
    ]) {
      const control = [...view.querySelectorAll("button")].find(b => b.textContent === button);
      expect(control).toBeDefined();
      await act(async () => control!.click());
      expect(picker).toHaveBeenLastCalledWith(action);
      expect(view.textContent).toContain(next);
    }
  });

  test("Linux points to the separate Window action on Wayland", async () => {
    const view = await renderPage(settingsWith(defaultHotkeysForPlatform("linux")), { platform: "linux" });
    expect(view.textContent).toContain("Capture Window");
    expect(view.textContent).toContain("Wayland");
    for (const option of ["window snapping", "X11"]) {
      expect(view.textContent).toContain(option);
    }
    expect(view.textContent).not.toContain("Click a window. Unbound by default — Quick Capture covers it.");
  });

  test("renders every Windows shortcut without Cmd or the Command glyph", async () => {
    const view = await renderPage();
    expect(view.textContent).toContain("Ctrl");
    expect(view.textContent).not.toMatch(/Cmd|⌘/);
  });

  test("describes Windows-only unbound defaults without an empty keycap label", async () => {
    const view = await renderPage();
    expect(
      view.textContent?.match(/Unbound by default on this platform/g)
    ).toHaveLength(2);
    expect(view.textContent).not.toMatch(/Defaults to\s+[—(]/);
  });

  test("treats canonical Windows spelling as the unchanged platform default", async () => {
    const defaults = defaultHotkeysForPlatform("win32");
    const view = await renderPage(
      settingsWith({ ...defaults, quickCapture: "Control+Shift+C" })
    );
    const reset = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Reset to defaults"
    );

    expect(view.textContent).not.toContain("customization");
    expect(reset?.disabled).toBe(true);
  });

  test("queries boot status on open and explains an inactive persisted binding", async () => {
    const settings = settingsWith();
    const status = activeStatus(settings.hotkeys);
    status.quickCapture = {
      key: "quickCapture",
      accelerator: settings.hotkeys.quickCapture,
      state: "inactive",
      failure: {
        code: "unavailable",
        message:
          "PwrSnap could not register Ctrl+Shift+C for Quick Capture. Choose another combination."
      }
    };

    const view = await renderPage(settings, { hotkeyStatus: status });

    expect(dispatchMock).toHaveBeenCalledWith("settings:hotkeyStatus", {});
    expect(view.querySelector("[role='alert']")?.textContent).toContain(
      "PwrSnap could not register Ctrl+Shift+C for Quick Capture."
    );
    expect(buttonByName("Retry Quick Capture hotkey")).not.toBeNull();
    expect(view.textContent).toContain("Ctrl");
  });

  test("portal updates refresh a saved shortcut from submitted to dismissed and bound", async () => {
    const settings = settingsWith();
    const status = activeStatus(settings.hotkeys);
    status.quickCapture.state = "submitted";
    let notify: (() => void) | undefined;
    const view = await renderPage(settings, {
      platform: "linux",
      hotkeyStatus: status,
      on: (channel, handler) => {
        if (channel === EVENT_CHANNELS.hotkeyStatusChanged) notify = handler;
        return () => undefined;
      }
    });
    expect(view.textContent).toContain("Quick Capture is awaiting desktop confirmation");
    expect(buttonByName("Retry Quick Capture hotkey")).not.toBeNull();

    await act(async () => {
      status.quickCapture = { ...status.quickCapture, state: "cancelled", failure: {
        code: "portal_cancelled", message: "The desktop shortcut confirmation was dismissed."
      } };
      notify?.();
    });
    expect(view.textContent).toContain("The desktop shortcut confirmation was dismissed.");
    expect(buttonByName("Retry Quick Capture hotkey")).not.toBeNull();

    await act(async () => {
      status.quickCapture = {
        ...status.quickCapture, state: "active", failure: null, portalTrigger: "Shift+Ctrl+J"
      };
      notify?.();
    });
    expect(view.textContent).toContain("Desktop shortcut · Shift+Ctrl+J");
    expect(view.querySelector('[aria-label="Retry Quick Capture hotkey"]')).toBeNull();
  });

  test("Retry replaces the inactive warning with active status", async () => {
    const settings = settingsWith();
    const failed = activeStatus(settings.hotkeys);
    failed.quickCapture = {
      key: "quickCapture",
      accelerator: settings.hotkeys.quickCapture,
      state: "inactive",
      failure: {
        code: "unavailable",
        message: "Quick Capture is not active — reserved or in use. Choose another."
      }
    };
    const retried = activeStatus(settings.hotkeys);
    const view = await renderPage(settings, {
      hotkeyStatus: failed,
      retryStatus: retried
    });

    await act(async () => {
      buttonByName("Retry Quick Capture hotkey").click();
      await Promise.resolve();
    });

    expect(dispatchMock).toHaveBeenCalledWith("settings:retryHotkey", {
      key: "quickCapture"
    });
    expect(view.textContent).not.toContain("reserved or in use");
    expect(
      Array.from(view.querySelectorAll("button")).some((button) =>
        button.getAttribute("aria-label")?.includes("Retry Quick Capture")
      )
    ).toBe(false);
  });

  test.each([false, true])("duplicate recovery follows saved ownership after Clear (another earlier row: %s)", async (anotherOwner) => {
    const chord = "Control+Shift+K";
    const blocked = anotherOwner ? "window" : "region";
    const label = anotherOwner ? "Window" : "Region";
    const initial = settingsWith({
      ...defaultHotkeysForPlatform("win32"), quickCapture: chord,
      region: "CommandOrControl+Shift+K", window: chord
    });
    const cleared = settingsWith({ ...initial.hotkeys, quickCapture: "" });
    const boot = activeStatus(initial.hotkeys);
    const duplicate = {
      code: "duplicate", conflictsWith: "quickCapture", message: "Duplicates Quick Capture."
    } as const;
    boot.region = { ...boot.region, state: "inactive", failure: duplicate };
    boot.window = { ...boot.window, state: "inactive", failure: duplicate };
    const recovered = activeStatus(cleared.hotkeys);
    recovered.window = { ...boot.window, failure: { ...duplicate, conflictsWith: "region" } };
    const view = await renderPage(initial, { hotkeyStatus: boot, retryStatus: recovered });
    const row = buttonByName(`Change ${label} hotkey`).closest(".pss__row")!;
    const retry = () => row.querySelector<HTMLButtonElement>(`[aria-label='Retry ${label} hotkey']`);
    expect(row.textContent).toContain("Quick Capture also uses");
    expect(retry()).toBeNull();

    patchMock.mockImplementationOnce(async () => {
      contextValue = { ...contextValue, settings: cleared };
      root?.render(createElement(HotkeysPage));
    });
    await act(async () => buttonByName("Clear Quick Capture hotkey").click());
    expect(row.querySelector(".pss__hk-recovery")?.textContent).not.toContain("Quick Capture");
    if (anotherOwner) {
      expect(row.textContent).toContain("Region also uses");
      expect(retry()).toBeNull();
    } else {
      expect(retry()).not.toBeNull();
      await act(async () => retry()?.click());
      expect(dispatchMock).toHaveBeenCalledWith("settings:retryHotkey", { key: blocked });
      expect(row.querySelector(".pss__hk-recovery")).toBeNull();
      expect(view.textContent).toContain("Windows registered it for PwrSnap.");
    }
  });

  test("does not show a stale failure for a newly persisted accelerator", async () => {
    const settings = settingsWith({
      ...defaultHotkeysForPlatform("win32"),
      quickCapture: "Control+Alt+R"
    });
    const stale = activeStatus(settings.hotkeys);
    stale.quickCapture = {
      key: "quickCapture",
      accelerator: "Control+Shift+C",
      state: "inactive",
      failure: {
        code: "unavailable",
        message: "Old Quick Capture is not active — reserved or in use."
      }
    };

    const view = await renderPage(settings, { hotkeyStatus: stale });

    expect(view.textContent).not.toContain("Old Quick Capture is not active");
    expect(
      Array.from(view.querySelectorAll("button")).some((button) =>
        button.getAttribute("aria-label")?.includes("Retry Quick Capture")
      )
    ).toBe(false);
  });

  test("hides recovery actions while recording and restores them after an unchanged save", async () => {
    const settings = settingsWith();
    const failed = activeStatus(settings.hotkeys);
    failed.quickCapture = {
      key: "quickCapture",
      accelerator: settings.hotkeys.quickCapture,
      state: "inactive",
      failure: {
        code: "unavailable",
        message: "Quick Capture is not active — reserved or in use."
      }
    };
    const save = deferredSignal();
    patchMock.mockImplementationOnce(() => save.promise);
    await renderPage(settings, { hotkeyStatus: failed });
    await act(async () => buttonByName("Change Quick Capture").click());

    await pressChord("r", "KeyR");

    expect(document.querySelector("[aria-label='Retry Quick Capture hotkey']")).toBeNull();

    await act(async () => {
      save.resolve();
      await save.promise;
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(buttonByName("Retry Quick Capture hotkey").disabled).toBe(false);
  });

  test("keeps the active recorder open when the transactional write rejects", async () => {
    patchMock.mockRejectedValueOnce(new Error("Windows could not register that shortcut."));
    const view = await renderPage();
    await act(async () => buttonByName("Change Quick Capture").click());
    await pressChord("r", "KeyR");

    expect(patchMock).toHaveBeenCalledWith({
      hotkeys: { quickCapture: "Control+Shift+R" }
    });
    expect(view.querySelector(".pss__hk-capture.is-recording")).not.toBeNull();
    expect(view.querySelector("[role='alert']")?.textContent).toContain(
      "Windows could not register that shortcut."
    );
    expect(view.querySelector("[role='alert']")?.textContent).not.toContain("still active");
  });

  test("a PwrSnap duplicate opens recovery without issuing a settings write", async () => {
    const view = await renderPage(settingsWith({ ...defaultHotkeysForPlatform("win32"), region: "Ctrl+Shift+R" }));
    await act(async () => buttonByName("Change Quick Capture").click());
    await pressChord("r", "KeyR");

    expect(patchMock).not.toHaveBeenCalled();
    expect(view.querySelector(".pss__hk-capture.is-recording")).toBeNull();
    expect(view.querySelector(".pss__hk-recovery-title")?.textContent).toContain("Region already uses");
    expect(document.activeElement).toBe(view.querySelector(".pss__hk-recovery-title"));
    const show = [...view.querySelectorAll("button")].find((button) => button.textContent === "Show Region")!;
    await act(async () => show.click());
    expect(document.activeElement).toBe(buttonByName("Change Region"));
  });

  test("the recovery flow preserves the saved shortcut until a suggested alternative commits", async () => {
    const settings = settingsWith();
    const stale = activeStatus({ ...settings.hotkeys, quickCapture: "Control+Shift+X" });
    const view = await renderPage(settings, { hotkeyStatus: stale });
    const candidateError = new SettingsPatchError("hotkey_unavailable", "Could not register shortcut.");
    patchMock.mockRejectedValueOnce(candidateError);
    await act(async () => buttonByName("Change Quick Capture").click());
    await pressChord("r", "KeyR");
    expect(view.querySelector(".pss__hk-kept")?.textContent).toContain("Still saved");
    expect(view.querySelector(".pss__hk-status")?.textContent).toBe("Checking");
    expect(dispatchMock).toHaveBeenCalledWith("settings:endHotkeyRecording", expect.anything());
    const alternatives = [...view.querySelectorAll<HTMLButtonElement>(".pss__hk-suggest-btn")];
    expect(alternatives).toHaveLength(3);

    patchMock.mockRejectedValueOnce(candidateError);
    await act(async () => alternatives[0]?.click());
    expect(patchMock).toHaveBeenLastCalledWith({ hotkeys: { quickCapture: "Alt+Shift+R" } });
    expect(alternatives[0]?.disabled).toBe(true);
    expect(alternatives[0]?.textContent).toContain("Not accepted");
    expect(document.activeElement).toBe(alternatives[1]);
    expect(contextValue.settings?.hotkeys.quickCapture).toBe(settings.hotkeys.quickCapture);

    const updated = settingsWith({ ...settings.hotkeys, quickCapture: "Control+Shift+F9" });
    dispatchMock.mockImplementation(async () => ({ ok: true, value: activeStatus(updated.hotkeys) }));
    patchMock.mockImplementationOnce(async () => {
      contextValue = { ...contextValue, settings: updated };
      root?.render(createElement(HotkeysPage));
    });
    await act(async () => alternatives[1]?.click());
    expect(patchMock).toHaveBeenLastCalledWith({ hotkeys: { quickCapture: "Control+Shift+F9" } });
    expect(view.querySelector(".pss__hk-recovery")).toBeNull();
    expect(view.querySelector(".pss__hk-confirm")?.textContent).toContain("Windows registered it for PwrSnap.");
    expect(document.activeElement).toBe(buttonByName("Change Quick Capture"));
  });

  test.each(["renderer releases", "main expires"] as const)(
    "refreshes the old binding after a save rejection when %s the lease",
    async (releasedBy) => {
      const settings = settingsWith();
      const active = activeStatus(settings.hotkeys);
      const suspended = {
        ...active, quickCapture: { ...active.quickCapture, state: "suspended" as const }
      };
      const view = await renderPage(settings);
      const originalDispatch = dispatchMock.getMockImplementation()!;
      let leased = false;
      dispatchMock.mockImplementation(async (name: string, req: Record<string, unknown>) => {
        if (name === "settings:beginHotkeyRecording") leased = true;
        if (name === "settings:endHotkeyRecording") {
          const ended = leased;
          leased = false;
          return { ok: true, value: { ended } };
        }
        if (name === "settings:hotkeyStatus") {
          return { ok: true, value: leased ? suspended : active };
        }
        return originalDispatch(name, req);
      });
      const reply = deferredSignal();
      patchMock.mockImplementationOnce(async () => {
        await reply.promise;
        throw new SettingsPatchError("hotkey_unavailable", "Could not register shortcut.");
      });

      await act(async () => buttonByName("Change Quick Capture").click());
      await pressChord("r", "KeyR");
      expect(leased).toBe(true);
      if (releasedBy === "main expires") leased = false;
      await act(async () => reply.resolve());

      expect(view.querySelector(".pss__hk-status")?.textContent).toBe("Active");
      expect(leased).toBe(false);
    }
  );

  test.each(["save", "cancel"] as const)(
    "shows a native re-registration failure after recorder %s",
    async (operation) => {
      const before = settingsWith();
      const settings = operation === "save"
        ? settingsWith({ ...before.hotkeys, quickCapture: "Control+Shift+R" })
        : before;
      const status = activeStatus(settings.hotkeys);
      const failedRegistration = `PwrSnap could not register ${operation === "save" ? "Ctrl+Shift+R" : "Ctrl+Shift+C"} for Quick Capture.`;
      const end = deferredSignal();
      let released = false;
      const view = await renderPage(before);
      const priorDispatch = dispatchMock.getMockImplementation();
      if (priorDispatch === undefined) throw new Error("Missing dispatch implementation");
      dispatchMock.mockImplementation(async (name: string, req: Record<string, unknown>) => {
        if (name === "settings:endHotkeyRecording") {
          await end.promise;
          released = true;
          return { ok: true, value: { ended: true } };
        }
        if (name === "settings:hotkeyStatus") {
          const value: HotkeyRegistrationStatusSnapshot = {
            ...status,
            quickCapture: {
              ...status.quickCapture,
              state: released ? "inactive" : "suspended",
              failure: released
                ? { code: "unavailable", message: failedRegistration }
                : null
            }
          };
          return { ok: true, value };
        }
        return priorDispatch(name, req);
      });

      await act(async () => buttonByName("Change Quick Capture").click());
      if (operation === "save") {
        patchMock.mockImplementationOnce(async () => {
          contextValue = { ...contextValue, settings };
          root?.render(createElement(HotkeysPage));
        });
        await pressChord("r", "KeyR");
      } else {
        await act(async () => buttonByName("Cancel recording Quick Capture").click());
      }

      expect(view.textContent).not.toContain(failedRegistration);
      await act(async () => {
        end.resolve();
        await end.promise;
      });
      expect(view.querySelector("[role='alert']")?.textContent ?? "").toContain(failedRegistration);
    }
  );

  test("opening and cancelling reset stops recording without changing a binding", async () => {
    const custom = settingsWith({
      ...defaultHotkeysForPlatform("win32"),
      quickCapture: "Control+Alt+K"
    });
    const view = await renderPage(custom);
    await act(async () => buttonByName("Change Quick Capture").click());
    expect(view.querySelector(".pss__hk-capture.is-recording")).not.toBeNull();

    const reset = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Reset to defaults"
    );
    if (reset === undefined) throw new Error("Missing reset button");
    await act(async () => reset.click());
    expect(view.querySelector("[role='dialog']")).not.toBeNull();
    expect(view.querySelector(".pss__hk-capture.is-recording")).toBeNull();
    expect(patchMock).not.toHaveBeenCalled();

    const cancel = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Cancel"
    );
    if (cancel === undefined) throw new Error("Missing modal Cancel button");
    await act(async () => cancel.click());
    expect(view.querySelector("[role='dialog']")).toBeNull();
    expect(patchMock).not.toHaveBeenCalled();
    expect(view.textContent).toContain("Ctrl");
  });

  test("keeps Reset disabled while a recorder lease is still preparing", async () => {
    const custom = settingsWith({
      ...defaultHotkeysForPlatform("win32"),
      quickCapture: "Control+Alt+K"
    });
    const view = await renderPage(custom);
    const priorDispatch = dispatchMock.getMockImplementation();
    if (priorDispatch === undefined) throw new Error("Missing dispatch implementation");
    const begin = deferredValue<{
      ok: true;
      value: {
        sessionId: string;
        generation: number;
        accepted: true;
        expiresAt: number;
      };
    }>();
    dispatchMock.mockImplementation((name: string, req: Record<string, unknown>) =>
      name === "settings:beginHotkeyRecording"
        ? begin.promise
        : priorDispatch(name, req)
    );

    await act(async () => buttonByName("Change Quick Capture").click());
    const reset = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Reset to defaults"
    );
    if (reset === undefined) throw new Error("Missing reset button");
    expect(reset.disabled).toBe(true);
    await act(async () => reset.click());
    expect(view.querySelector("[role='dialog']")).toBeNull();

    const beginCall = dispatchMock.mock.calls.find(
      ([name]) => name === "settings:beginHotkeyRecording"
    );
    const req = beginCall?.[1] as
      | { sessionId: string; generation: number }
      | undefined;
    if (req === undefined) throw new Error("Missing begin request");
    await act(async () => {
      begin.resolve({
        ok: true,
        value: {
          ...req,
          accepted: true,
          expiresAt: Date.now() + 120_000
        }
      });
      await begin.promise;
      await Promise.resolve();
    });
    expect(view.querySelector(".pss__hk-capture.is-recording")).not.toBeNull();
    expect(view.querySelector("[role='dialog']")).toBeNull();
  });

  test("a failed reset remains open with its error", async () => {
    patchMock.mockRejectedValueOnce(new Error("PwrSnap could not register a default shortcut."));
    const view = await renderPage(
      settingsWith({
        ...defaultHotkeysForPlatform("win32"),
        quickCapture: "Control+Alt+K"
      })
    );
    const reset = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Reset to defaults"
    );
    if (reset === undefined) throw new Error("Missing reset button");
    await act(async () => reset.click());
    const confirm = Array.from(view.querySelectorAll<HTMLButtonElement>("button")).find(
      (button) => button.textContent === "Reset 1 hotkey"
    );
    if (confirm === undefined) throw new Error("Missing modal confirm button");
    await act(async () => {
      confirm.click();
      await Promise.resolve();
    });

    expect(patchMock).toHaveBeenCalledWith({
      hotkeys: defaultHotkeysForPlatform("win32")
    });
    expect(view.querySelector("[role='dialog']")).not.toBeNull();
    expect(view.querySelector("[role='alert']")?.textContent).toContain(
      "PwrSnap could not register a default shortcut."
    );
    expect(view.querySelector("[role='alert']")?.textContent).not.toContain("still active");
  });

  test("only the explicit Clear control sends an unbind patch", async () => {
    await renderPage();
    await act(async () => {
      buttonByName("Clear Quick Capture hotkey").click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(patchMock).toHaveBeenCalledWith({ hotkeys: { quickCapture: "" } });
    expect(
      dispatchMock.mock.calls.filter(([name]) => name === "settings:hotkeyStatus")
    ).toHaveLength(2);
  });
});
