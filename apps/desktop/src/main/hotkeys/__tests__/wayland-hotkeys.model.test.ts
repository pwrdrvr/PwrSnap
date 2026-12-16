import fc from "fast-check";
import { defaultHotkeysForPlatform } from "@pwrsnap/shared";
import { expect, it, vi } from "vitest";
import {
  HotkeyRegistrationManager,
  type HotkeyPortal
} from "../hotkey-registration-manager";
import { HotkeyRecorderSuspension } from "../hotkey-recorder-suspension";
import { defaultSettings } from "../../settings/desktop-settings-service";

function harness(closed?: Promise<void>) {
  const requests: Parameters<HotkeyPortal>[] = [];
  const portal: HotkeyPortal = (...request) => {
    requests.push(request);
    return closed;
  };
  const activate = vi.fn();
  const register = vi.fn(() => true);
  const unregister = vi.fn();
  const manager = new HotkeyRegistrationManager({
    platform: "linux",
    registrar: { isRegistered: () => false, register, unregister },
    portal,
    callbackFor: () => activate,
    logger: { warn: vi.fn(), error: vi.fn() }
  });
  const hotkeys = defaultHotkeysForPlatform("linux");
  manager.initialize(hotkeys);
  return { manager, hotkeys, requests, activate, register, unregister };
}

const approval = new Map([["quickCapture", "Shift+Ctrl+C"]]);

it.each(["cancelled", "rejected"] as const)(
  "can retry a submitted shortcut after a %s portal response",
  (outcome) => {
    const { manager, requests, activate, register, unregister } = harness();
    const [bindings, signal, resolve] = requests[0]!;
    expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
    expect(manager.snapshot().size).toBe(0);
    bindings[0]!.activate();
    resolve(outcome);
    expect(manager.statusSnapshot().quickCapture.state).toBe(outcome);
    expect(activate).not.toHaveBeenCalled();

    expect(manager.retry("quickCapture").quickCapture.state).toBe("submitted");
    expect(signal.aborted).toBe(true);
    requests[1]![2](approval);
    expect(manager.statusSnapshot().quickCapture).toMatchObject({
      state: "active", portalTrigger: "Shift+Ctrl+C", failure: null
    });
    requests[1]![0][0]!.activate();
    expect(activate).toHaveBeenCalledTimes(1);
    manager.retry("quickCapture");
    expect(requests).toHaveLength(2);
    expect(register).not.toHaveBeenCalled();
    expect(unregister).not.toHaveBeenCalled();
  }
);

it("publishes only the triggers listed by the portal and does not retry an omitted shortcut on recorder close", () => {
  const { manager, hotkeys, requests } = harness();
  const withWindow = { ...hotkeys, window: "Ctrl+Shift+W" };
  manager.prepare(hotkeys, withWindow).commit();
  requests[1]![2](approval);
  expect(manager.statusSnapshot().window.state).toBe("rejected");
  manager.suspendNative();
  expect(manager.statusSnapshot().quickCapture.state).toBe("suspended");
  manager.restoreNative();
  expect(requests[2]![0].map(({ key }) => key)).toEqual(["quickCapture"]);
  expect(manager.statusSnapshot().window.state).toBe("rejected");
});

it("ignores every old result and activation following a retry, rebind, clear, or recorder lease", () => {
  fc.assert(fc.property(
    fc.constantFrom("retry", "rebind", "clear", "suspend", "suspend and restore", "record and restore"),
    fc.array(fc.constantFrom("bound", "rejected", "cancelled", "activate"), { minLength: 1, maxLength: 12 }),
    (operation, staleEvents) => {
      const { manager, hotkeys, requests, activate } = harness();
      const [oldBindings, oldSignal, resolveOld] = requests[0]!;
      const replacement = { ...hotkeys, quickCapture: "Ctrl+Shift+J" };
      let expected = "submitted";
      let saved = hotkeys.quickCapture;

      switch (operation) {
        case "retry":
          manager.retry("quickCapture");
          break;
        case "rebind":
          manager.prepare(hotkeys, replacement).commit();
          saved = replacement.quickCapture;
          break;
        case "clear":
          manager.prepare(hotkeys, { ...hotkeys, quickCapture: "" }).commit();
          expected = "unbound";
          saved = "";
          break;
        case "suspend":
          manager.suspendNative();
          expected = "suspended";
          break;
        case "suspend and restore":
          manager.suspendNative();
          manager.restoreNative();
          break;
        case "record and restore":
          manager.suspendNative();
          manager.prepare(hotkeys, replacement).commit();
          expect(requests).toHaveLength(1);
          manager.restoreNative();
          saved = replacement.quickCapture;
          break;
      }
      expect(oldSignal.aborted).toBe(true);
      for (const event of staleEvents) {
        if (event === "activate") oldBindings[0]!.activate();
        else resolveOld(event === "bound" ? approval : event);
        expect(manager.statusSnapshot().quickCapture).toMatchObject({
          state: expected, accelerator: saved, failure: null
        });
        expect(activate).not.toHaveBeenCalled();
      }
    }
  ));
});

it("keeps the current request alive while a replacement is being saved", () => {
  const { manager, hotkeys, requests } = harness();
  const edit = manager.prepare(hotkeys, { ...hotkeys, quickCapture: "Ctrl+Shift+J" });
  requests[0]![2](approval);
  edit.rollback();
  expect(requests).toHaveLength(1);
  expect(requests[0]![1].aborted).toBe(false);
  expect(manager.statusSnapshot().quickCapture.state).toBe("active");
});

it("waits for the compositor to release its grabs and restores them if the recorder closes during that wait", async () => {
  let release!: () => void;
  const closed = new Promise<void>((resolve) => { release = resolve; });
  const { manager, hotkeys, requests } = harness(closed);
  requests[0]![2](approval);
  const settings = { ...defaultSettings(), hotkeys };
  let next: Promise<unknown> = Promise.resolve();
  const recorder = new HotkeyRecorderSuspension({
    logger: { info: vi.fn(), warn: vi.fn() },
    coordinator: {
      registrationManager: manager,
      withSerializedSettings: (operation) => {
        const result = next.then(() => operation(settings));
        next = result.catch(() => undefined);
        return result;
      }
    }
  });

  const begin = recorder.begin("session", 1, 42, "documentepoch0001");
  await Promise.resolve();
  expect(requests[0]![1].aborted).toBe(true);
  expect(recorder.snapshot()).toBeNull();
  const close = recorder.releaseOwner(42, "documentepoch0001", "window closed");
  release();

  await expect(begin).resolves.toMatchObject({ accepted: false });
  await close;
  expect(manager.isNativeSuspended()).toBe(false);
  expect(requests).toHaveLength(2);
  expect(manager.statusSnapshot().quickCapture.state).toBe("submitted");
});
